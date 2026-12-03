// Package client calls the Hangar broker's API. The types and the operation constants are generated from
// docs/api/openapi.json (generated.go); this file is the small hand-written part that sends a request.
package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Client is one broker and the API token it is called with.
type Client struct {
	BaseURL   string
	Token     string
	HTTP      *http.Client
	UserAgent string
}

// New answers a client for the broker at baseURL.
func New(baseURL, token, version string) *Client {
	return &Client{
		BaseURL:   strings.TrimRight(baseURL, "/"),
		Token:     token,
		HTTP:      &http.Client{Timeout: 60 * time.Second},
		UserAgent: "terraform-provider-hangar/" + version,
	}
}

// Error is the broker's answer when it refuses a request.
type Error struct {
	Status  int
	Code    string
	Message string
	Path    string
}

func (e *Error) Error() string {
	if e.Path != "" {
		return fmt.Sprintf("%s: %s (%s)", e.Code, e.Message, e.Path)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// IsNotFound says whether err is the broker answering that the thing is not there.
func IsNotFound(err error) bool {
	var apiErr *Error
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound
}

// Path fills an operation's {name} placeholders, in order, with params (each escaped).
func Path(op string, params ...string) (method, path string, err error) {
	method, path, ok := strings.Cut(op, " ")
	if !ok {
		return "", "", fmt.Errorf("not an operation: %q", op)
	}
	for _, param := range params {
		start := strings.Index(path, "{")
		end := strings.Index(path, "}")
		if start < 0 || end < start {
			return "", "", fmt.Errorf("%s has fewer parameters than %d", op, len(params))
		}
		path = path[:start] + url.PathEscape(param) + path[end+1:]
	}
	if strings.Contains(path, "{") {
		return "", "", fmt.Errorf("%s needs more parameters than %d", op, len(params))
	}
	return method, path, nil
}

// Do calls operation op (an Op constant) with its path parameters, sending body as JSON when it is not nil
// and decoding the answer into out when out is not nil.
func (c *Client) Do(ctx context.Context, op string, params []string, body, out any) error {
	method, path, err := Path(op, params...)
	if err != nil {
		return err
	}
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(encoded)
	}
	request, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, reader)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+c.Token)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", c.UserAgent)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := c.HTTP.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 16<<20))
	if err != nil {
		return err
	}
	if response.StatusCode >= 300 {
		var refused ErrorResponse
		if json.Unmarshal(data, &refused) == nil && refused.Error.Code != "" {
			apiErr := &Error{Status: response.StatusCode, Code: refused.Error.Code, Message: refused.Error.Message}
			if refused.Error.Path != nil {
				apiErr.Path = *refused.Error.Path
			}
			return apiErr
		}
		return &Error{Status: response.StatusCode, Code: "http_" + fmt.Sprint(response.StatusCode), Message: strings.TrimSpace(string(data))}
	}
	if out == nil || len(data) == 0 {
		return nil
	}
	return json.Unmarshal(data, out)
}
