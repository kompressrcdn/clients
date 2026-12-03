package kompressr

import (
	"crypto/tls"
	"encoding/binary"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// The server sends specific HTTP/2 frames after consuming the stream. Unlike
// ordinary handler errors, these are eligible for native transport recovery
// when a request has a rewindable body.
func TestUploadHTTP2PeerRecoveryDoesNotResend(t *testing.T) {
	for _, tc := range []struct {
		name  string
		frame byte
		code  uint32
		last  bool
	}{
		{name: "protocol-error", frame: 3, code: 1},
		{name: "refused-stream", frame: 3, code: 7},
		{name: "goaway-before-stream", frame: 7},
		{name: "goaway-through-stream", frame: 7, last: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var starts, completed atomic.Int32
			server := httptest.NewUnstartedServer(nil)
			server.EnableHTTP2 = true
			server.Config.TLSNextProto = map[string]func(*http.Server, *tls.Conn, http.Handler){
				"h2": func(_ *http.Server, conn *tls.Conn, _ http.Handler) {
					if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
						t.Error(err)
						return
					}
					const preface = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
					var greeting [len(preface)]byte
					if _, err := io.ReadFull(conn, greeting[:]); err != nil || string(greeting[:]) != preface {
						t.Errorf("HTTP/2 preface: %v", err)
						return
					}
					// An empty server SETTINGS frame.
					if _, err := conn.Write([]byte{0, 0, 0, 4, 0, 0, 0, 0, 0}); err != nil {
						t.Error(err)
						return
					}
					var header [9]byte
					for {
						if _, err := io.ReadFull(conn, header[:]); err != nil {
							return
						}
						size := int(header[0])<<16 | int(header[1])<<8 | int(header[2])
						if _, err := io.CopyN(io.Discard, conn, int64(size)); err != nil {
							return
						}
						if header[3] == 1 { // HEADERS
							starts.Add(1)
						}
						if header[3] != 0 || header[4]&1 == 0 { // DATA with END_STREAM
							continue
						}
						completed.Add(1)
						stream := binary.BigEndian.Uint32(header[5:])
						switch tc.frame {
						case 3: // RST_STREAM
							frame := []byte{0, 0, 4, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0}
							binary.BigEndian.PutUint32(frame[5:], stream)
							binary.BigEndian.PutUint32(frame[9:], tc.code)
							if _, err := conn.Write(frame); err != nil {
								t.Error(err)
								return
							}
							continue
						case 7: // GOAWAY, NO_ERROR
							frame := []byte{0, 0, 8, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0}
							if tc.last {
								binary.BigEndian.PutUint32(frame[9:], stream)
							}
							if _, err := conn.Write(frame); err != nil {
								t.Error(err)
							}
							return
						}
					}
				},
			}
			server.StartTLS()
			defer server.Close()
			sdk, err := New(Config{
				APIKey: "fixture", APIBaseURL: server.URL, UploadTimeout: 3 * time.Second,
				HTTPTransport: server.Client().Transport.(*http.Transport),
			})
			if err != nil {
				t.Fatal(err)
			}
			defer sdk.CloseIdleConnections()
			_, err = sdk.UploadBytes(background, nil, "empty.png", UploadOptions{})
			failure := mustError(t, err, "NETWORK_ERROR")
			if !failure.MayHaveSucceeded || starts.Load() != 1 || completed.Load() != 1 {
				t.Fatalf("failure=%v started=%d complete=%d", failure, starts.Load(), completed.Load())
			}
		})
	}
}
