package client

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPath(t *testing.T) {
	method, path, err := Path(OpRedeliverWebhook, "wh-1", "whd/2")
	if err != nil || method != "POST" || path != "/v1/webhooks/wh-1/deliveries/whd%2F2:redeliver" {
		t.Fatalf("got %q %q %v", method, path, err)
	}
	if _, _, err := Path(OpGetWebhook); err == nil {
		t.Fatal("a missing parameter is an error")
	}
	if _, _, err := Path(OpListWebhooks, "extra"); err == nil {
		t.Fatal("an extra parameter is an error")
	}
}

func TestDo(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer isls_test" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/orgs":
			var body CreateOrgRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(Org{Slug: body.Slug, Name: body.Name, Role: "owner", CreatedAt: "2026-12-01T00:00:00Z"})
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"not_found","message":"no org nope","retryable":false}}`))
		}
	}))
	defer server.Close()
	c := New(server.URL+"/", "isls_test", "test")

	var org Org
	if err := c.Do(context.Background(), OpCreateOrg, nil, CreateOrgRequest{Slug: "infra", Name: "Infra"}, &org); err != nil {
		t.Fatal(err)
	}
	if org.Slug != "infra" || org.Role != "owner" {
		t.Fatalf("got %+v", org)
	}
	err := c.Do(context.Background(), OpGetOrg, []string{"nope"}, nil, &org)
	if !IsNotFound(err) || err.Error() != "not_found: no org nope" {
		t.Fatalf("got %v", err)
	}
}

// misbehaving answers 503 (retryable) to the first `busy` requests on each path, then 200; /hang never answers.
func misbehaving(t *testing.T, busy int, retryAfter string) (*httptest.Server, func(string) int) {
	var mu sync.Mutex
	hits := map[string]int{}
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits[r.Method+" "+r.URL.Path]++
		n := hits[r.Method+" "+r.URL.Path]
		mu.Unlock()
		if strings.HasPrefix(r.URL.Path, "/hang") {
			<-release
			return
		}
		if n <= busy {
			if retryAfter != "" {
				w.Header().Set("Retry-After", retryAfter)
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"backend_unavailable","message":"busy","retryable":true}}`))
			return
		}
		_ = json.NewEncoder(w).Encode(Org{Slug: "infra", Name: "Infra", Role: "owner", CreatedAt: "2026-12-01T00:00:00Z"})
	}))
	t.Cleanup(func() { close(release); server.Close() })
	return server, func(key string) int { mu.Lock(); defer mu.Unlock(); return hits[key] }
}

func TestDefaults(t *testing.T) {
	c := New("http://x", "t", "test")
	if c.HTTP.Timeout != 30*time.Second || c.Retries != 2 || DefaultTimeout != 30*time.Second || DefaultRetries != 2 {
		t.Fatalf("got timeout %v, retries %d: the SDKs wait 30 s and retry twice", c.HTTP.Timeout, c.Retries)
	}
}

func TestRetriesIdempotentRequests(t *testing.T) {
	server, hits := misbehaving(t, 1, "")
	c := New(server.URL, "t", "test")
	var org Org
	if err := c.Do(context.Background(), OpGetOrg, []string{"infra"}, nil, &org); err != nil || org.Slug != "infra" {
		t.Fatalf("got %+v %v", org, err)
	}
	if got := hits("GET /v1/orgs/infra"); got != 2 {
		t.Fatalf("GET was sent %d times, want 2", got)
	}
	// A POST is never sent twice.
	err := c.Do(context.Background(), OpCreateOrg, nil, CreateOrgRequest{Slug: "infra", Name: "Infra"}, &org)
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Status != 503 || !apiErr.Retryable || hits("POST /v1/orgs") != 1 {
		t.Fatalf("got %v, POST sent %d times", err, hits("POST /v1/orgs"))
	}
}

func TestGivesUpAfterItsRetriesAndHonoursRetryAfter(t *testing.T) {
	server, hits := misbehaving(t, 100, "1")
	c := New(server.URL, "t", "test")
	started := time.Now()
	err := c.Do(context.Background(), OpGetOrg, []string{"infra"}, nil, nil)
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Code != "backend_unavailable" || apiErr.RetryAfter != time.Second {
		t.Fatalf("got %#v", err)
	}
	if got := hits("GET /v1/orgs/infra"); got != 1+DefaultRetries {
		t.Fatalf("GET was sent %d times, want %d", got, 1+DefaultRetries)
	}
	if elapsed := time.Since(started); elapsed < 2*time.Second {
		t.Fatalf("answered after %v: Retry-After asked for 1 s between tries", elapsed)
	}
}

func TestGivesUpOnALongRetryAfterAndNeverRetriesA409(t *testing.T) {
	var mu sync.Mutex
	hits := map[string]int{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits[r.Method]++
		mu.Unlock()
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"conflict","message":"taken","retryable":true}}`))
			return
		}
		w.Header().Set("Retry-After", "3600")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"code":"quota_exceeded","message":"later","retryable":true}}`))
	}))
	t.Cleanup(server.Close)
	c := New(server.URL, "t", "test")
	started := time.Now()
	err := c.Do(context.Background(), OpGetOrg, []string{"infra"}, nil, nil)
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Status != 429 || apiErr.RetryAfter != time.Hour || time.Since(started) > time.Second {
		t.Fatalf("got %#v after %v", err, time.Since(started))
	}
	err = c.Do(context.Background(), OpDeleteOrg, []string{"infra"}, nil, nil)
	if !errors.As(err, &apiErr) || apiErr.Status != 409 || !apiErr.Retryable {
		t.Fatalf("got %#v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if hits["GET"] != 1 || hits["DELETE"] != 1 {
		t.Fatalf("sent %v, want each once", hits)
	}
}

func TestTimeoutAndUnreachableAreErrors(t *testing.T) {
	server, hits := misbehaving(t, 0, "")
	c := New(server.URL+"/hang", "t", "test")
	c.HTTP.Timeout = 200 * time.Millisecond
	started := time.Now()
	err := c.Do(context.Background(), OpGetOrg, []string{"infra"}, nil, nil)
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Code != "timeout" || apiErr.Status != 0 || time.Since(started) > 2*time.Second {
		t.Fatalf("got %#v after %v", err, time.Since(started))
	}
	if got := hits("GET /hang/v1/orgs/infra"); got != 1 {
		t.Fatalf("a timed-out GET was sent %d times, want 1", got)
	}
	refused := New("http://127.0.0.1:1", "t", "test")
	refused.Retries = 0
	err = refused.Do(context.Background(), OpGetOrg, []string{"infra"}, nil, nil)
	if !errors.As(err, &apiErr) || apiErr.Code != "unreachable" || apiErr.Status != 0 || !apiErr.Retryable || errors.Unwrap(apiErr) == nil {
		t.Fatalf("got %#v", err)
	}
	if !strings.Contains(err.Error(), "could not reach http://127.0.0.1:1/v1/orgs/infra") {
		t.Fatalf("got %q", err.Error())
	}
}
