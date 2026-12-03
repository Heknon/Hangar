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
	"strconv"
	"strings"
	"time"
)

// The SDKs' defaults (packages/sdk, sdks/python): each attempt waits 30 s for the broker's answer, and a GET, HEAD,
// PUT or DELETE is tried twice more when the broker could not be reached or answered a retryable error or a 5xx,
// after 250 ms then 500 ms, or the Retry-After it sent. Never a POST or PATCH, never after a timeout or a 409 (a
// conflict asking again does not settle), and not when Retry-After asks for more than 10 s: the error is returned
// at once, its RetryAfter saying when to try.
const (
	DefaultTimeout = 30 * time.Second
	DefaultRetries = 2
	maxRetryAfter  = 10 * time.Second
)

var idempotent = map[string]bool{"GET": true, "HEAD": true, "PUT": true, "DELETE": true, "OPTIONS": true}

// Client is one broker and the API token it is called with.
type Client struct {
	BaseURL   string
	Token     string
	HTTP      *http.Client
	UserAgent string
	// Retries is how many times an idempotent request is tried again (DefaultRetries); 0 turns it off.
	Retries int
}

// New answers a client for the broker at baseURL.
func New(baseURL, token, version string) *Client {
	return &Client{
		BaseURL:   strings.TrimRight(baseURL, "/"),
		Token:     token,
		HTTP:      &http.Client{Timeout: DefaultTimeout},
		UserAgent: "terraform-provider-hangar/" + version,
		Retries:   DefaultRetries,
	}
}

// Error is the broker's answer when it refuses a request. With Status 0 the broker did not answer: Code
// "unreachable" (no connection; Unwrap gives the cause) or "timeout".
type Error struct {
	Status     int
	Code       string
	Message    string
	Path       string
	Retryable  bool
	RetryAfter time.Duration
	cause      error
}

func (e *Error) Unwrap() error { return e.cause }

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
// and decoding the answer into out when out is not nil. An idempotent operation is tried again as Retries says.
func (c *Client) Do(ctx context.Context, op string, params []string, body, out any) error {
	method, path, err := Path(op, params...)
	if err != nil {
		return err
	}
	var encoded []byte
	if body != nil {
		if encoded, err = json.Marshal(body); err != nil {
			return err
		}
	}
	retries := 0
	if idempotent[method] {
		retries = c.Retries
	}
	for attempt := 0; ; attempt++ {
		err = c.attempt(ctx, method, path, body != nil, encoded, out)
		var apiErr *Error
		if err == nil || attempt >= retries || !errors.As(err, &apiErr) || !worthRetrying(apiErr) {
			return err
		}
		wait := apiErr.RetryAfter
		if wait == 0 {
			wait = 250 * time.Millisecond << attempt
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(wait):
		}
	}
}

// worthRetrying says whether asking again may help: not after a timeout or a 409, nor when the broker asks to wait
// longer than maxRetryAfter.
func worthRetrying(err *Error) bool {
	if err.Code == "timeout" || err.Status == http.StatusConflict || err.RetryAfter > maxRetryAfter {
		return false
	}
	return err.Retryable || err.Status >= 500
}

func (c *Client) attempt(ctx context.Context, method, path string, hasBody bool, encoded []byte, out any) error {
	var reader io.Reader
	if hasBody {
		reader = bytes.NewReader(encoded)
	}
	request, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, reader)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+c.Token)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", c.UserAgent)
	if hasBody {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := c.HTTP.Do(request)
	if err != nil {
		return unanswered(ctx, method, c.BaseURL+path, err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 16<<20))
	if err != nil {
		return unanswered(ctx, method, c.BaseURL+path, err)
	}
	if response.StatusCode >= 300 {
		var after time.Duration
		if seconds, err := strconv.Atoi(response.Header.Get("Retry-After")); err == nil && seconds >= 0 {
			after = time.Duration(seconds) * time.Second
		}
		var refused ErrorResponse
		if json.Unmarshal(data, &refused) == nil && refused.Error.Code != "" {
			apiErr := &Error{Status: response.StatusCode, Code: refused.Error.Code, Message: refused.Error.Message, Retryable: refused.Error.Retryable, RetryAfter: after}
			if refused.Error.Path != nil {
				apiErr.Path = *refused.Error.Path
			}
			return apiErr
		}
		return &Error{Status: response.StatusCode, Code: "http_" + fmt.Sprint(response.StatusCode), Message: strings.TrimSpace(string(data)), Retryable: response.StatusCode >= 500, RetryAfter: after}
	}
	if out == nil || len(data) == 0 {
		return nil
	}
	return json.Unmarshal(data, out)
}

// unanswered is a request the broker gave no answer to, as an *Error; the caller's own cancellation stays as it is.
func unanswered(ctx context.Context, method, url string, err error) error {
	if ctx.Err() != nil {
		return err
	}
	var netErr interface{ Timeout() bool }
	if errors.As(err, &netErr) && netErr.Timeout() {
		return &Error{Code: "timeout", Message: fmt.Sprintf("%s %s had no answer in time", method, url), Retryable: true, cause: err}
	}
	return &Error{Code: "unreachable", Message: fmt.Sprintf("could not reach %s: %v", url, err), Retryable: true, cause: err}
}
