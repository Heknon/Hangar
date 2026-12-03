// A Hangar webhook receiver in Go, with nothing but the standard library.
//
//	HANGAR_WEBHOOK_SECRET=whsec_... PORT=8000 go run examples/webhooks/verify.go
//
// Every delivery is signed: X-Hangar-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, keyed with
// the webhook's secret. Check it against the raw body before parsing, and refuse one older than five minutes (a
// replay).
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const toleranceSeconds = 300

var hexDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Event is what every delivery carries.
type Event struct {
	ID        string          `json:"id"`
	Type      string          `json:"type"`
	CreatedAt string          `json:"createdAt"`
	Owner     string          `json:"owner"`
	Org       string          `json:"org,omitempty"`
	Data      json.RawMessage `json:"data"`
}

// Verify answers the event if the signature is the webhook's and recent.
func Verify(secret, header string, body []byte, now time.Time) (*Event, error) {
	parts := map[string]string{}
	for _, part := range strings.Split(header, ",") {
		if key, value, ok := strings.Cut(part, "="); ok {
			parts[key] = value
		}
	}
	timestamp, err := strconv.ParseInt(parts["t"], 10, 64)
	if err != nil || !hexDigest.MatchString(parts["v1"]) {
		return nil, errors.New("malformed signature")
	}
	if math.Abs(float64(now.Unix()-timestamp)) > toleranceSeconds {
		return nil, errors.New("too old")
	}
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%d.", timestamp)
	mac.Write(body)
	given, _ := hex.DecodeString(parts["v1"])
	if !hmac.Equal(mac.Sum(nil), given) {
		return nil, errors.New("bad signature")
	}
	var event Event
	if err := json.Unmarshal(body, &event); err != nil {
		return nil, err
	}
	return &event, nil
}

func main() {
	secret := os.Getenv("HANGAR_WEBHOOK_SECRET")
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		event, err := Verify(secret, r.Header.Get("X-Hangar-Signature"), body, time.Now())
		if err != nil {
			fmt.Println("refused:", err)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		// Answer fast: a 2xx is all the broker needs; do slow work after.
		fmt.Println("event", event.Type, event.ID)
		w.WriteHeader(http.StatusNoContent)
	})
	port := os.Getenv("PORT")
	if port == "" {
		port = "8000"
	}
	listener, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("listening")
	if err := http.Serve(listener, nil); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
