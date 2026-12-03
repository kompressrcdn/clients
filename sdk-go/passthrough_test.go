package kompressr

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestPassthroughConfirmation(t *testing.T) {
	for _, ack := range []any{true, false, nil, "true"} {
		calls := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls++
			if r.URL.String() != "/api/upload?passthrough=true" {
				t.Errorf("query: %s", r.URL)
			}
			io.Copy(io.Discard, r.Body)
			data := acceptedFixture()
			data["status"] = "processed"
			data["asset_type"] = "file"
			if ack != nil {
				data["passthrough"] = ack
			}
			json.NewEncoder(w).Encode(map[string]any{"success": true, "data": data})
		}))
		c, e := New(Config{APIKey: "fixture", APIBaseURL: server.URL})
		if e != nil {
			t.Fatal(e)
		}
		flag := true
		result, e := c.UploadBytes(background, nil, "empty", UploadOptions{Passthrough: &flag})
		if ack == true {
			if e != nil || result.Passthrough == nil || !*result.Passthrough {
				t.Fatalf("confirmation: %v", e)
			}
		} else {
			var failure *Error
			if !errors.As(e, &failure) || failure.Code != "INVALID_RESPONSE" || failure.AssetID != 42 || !failure.MayHaveSucceeded {
				t.Fatalf("recovery: %#v", e)
			}
		}
		if calls != 1 {
			t.Fatalf("replayed %d", calls)
		}
		c.CloseIdleConnections()
		server.Close()
	}
}

func TestPartialUploadErrorRecovery(t *testing.T) {
	for _, status := range []int{403, 409, 500} {
		for _, id := range []any{42, 0, -1, 1.5, "42", nil, int64(9007199254740992)} {
			calls := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				io.Copy(io.Discard, r.Body)
				w.WriteHeader(status)
				json.NewEncoder(w).Encode(map[string]any{"success": false, "code": "PASSTHROUGH_NOT_READY", "data": map[string]any{"asset_id": id}})
			}))
			c, err := New(Config{APIKey: "fixture", APIBaseURL: server.URL})
			if err != nil {
				t.Fatal(err)
			}
			flag := true
			_, err = c.UploadBytes(background, nil, "empty", UploadOptions{Passthrough: &flag})
			var failure *Error
			expected := int64(0)
			if id == 42 {
				expected = 42
			}
			if !errors.As(err, &failure) || failure.AssetID != expected || failure.MayHaveSucceeded != (expected == 42 || status >= 500) || failure.Status != status {
				t.Fatalf("status=%d id=%v failure=%#v", status, id, err)
			}
			if calls != 1 {
				t.Fatal("upload replayed")
			}
			c.CloseIdleConnections()
			server.Close()
		}
	}
}

func TestUploadNegotiatesHTTP2WithoutReplayingLostReply(t *testing.T) {
	var calls atomic.Int32
	var connections atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if r.ProtoMajor != 2 {
			t.Errorf("expected HTTP/2, got %s", r.Proto)
		}
		body, err := r.MultipartReader()
		if err != nil {
			t.Error(err)
			return
		}
		file, err := body.NextPart()
		if err != nil {
			t.Error(err)
			return
		}
		content, err := io.ReadAll(file)
		if err != nil || string(content) != "sample" || file.Header.Get("Content-Type") != "image/png" {
			t.Error("upload bytes or media type differed")
		}
		if n == 4 {
			panic(http.ErrAbortHandler)
		}
		json.NewEncoder(w).Encode(map[string]any{"success": true, "data": acceptedFixture()})
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			connections.Add(1)
		}
	}
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	sdk, err := New(Config{APIKey: "fixture", APIBaseURL: server.URL, HTTPTransport: server.Client().Transport.(*http.Transport)})
	if err != nil {
		t.Fatal(err)
	}
	defer sdk.CloseIdleConnections()
	for i := 1; i <= 4; i++ {
		_, err := sdk.UploadBytes(background, []byte("sample"), "PRODUCT.PNG", UploadOptions{})
		if i < 4 && err != nil {
			t.Fatal(err)
		}
		if i == 4 {
			var failure *Error
			if !errors.As(err, &failure) || !failure.MayHaveSucceeded {
				t.Fatalf("lost response was not uncertain: %v", err)
			}
		}
	}
	if calls.Load() != 4 || connections.Load() != 1 {
		t.Fatalf("attempts=%d connections=%d", calls.Load(), connections.Load())
	}
}

func TestUploadReceiptAndExplicitFileType(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Error(err)
			return
		}
		defer r.MultipartForm.RemoveAll()
		if r.MultipartForm.File["file"][0].Header.Get("Content-Type") != "application/octet-stream" {
			t.Error("explicit media type did not override extension")
		}
		json.NewEncoder(w).Encode(map[string]any{"success": true, "data": acceptedFixture()})
	}))
	defer server.Close()
	sdk, err := New(Config{APIKey: "fixture", APIBaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer sdk.CloseIdleConnections()
	_, err = sdk.UploadBytesWithContentType(background, nil, "photo.png", UploadOptions{Visibility: "private"}, "Application/Octet-Stream")
	var failure *Error
	if !errors.As(err, &failure) || failure.Code != "INVALID_RESPONSE" || failure.AssetID != 42 || !failure.MayHaveSucceeded {
		t.Fatalf("visibility mismatch did not preserve recovery: %v", err)
	}
	_, err = sdk.UploadBytesWithContentType(background, nil, "photo.png", UploadOptions{}, "image/png; profile=sample")
	if !errors.As(err, &failure) || failure.Code != "INVALID_ARGUMENT" || calls != 1 {
		t.Fatalf("invalid media type was not rejected before dispatch: %v (%d attempts)", err, calls)
	}
}
