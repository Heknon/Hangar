package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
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
		if r.Header.Get("Authorization") != "Bearer hgs_test" {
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
	c := New(server.URL+"/", "hgs_test", "test")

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
