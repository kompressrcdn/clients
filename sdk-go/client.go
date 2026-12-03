package kompressr

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"math/rand/v2"
	"mime/multipart"
	"net/textproto"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// Client is safe for concurrent use. Reuse it; keep application credentials and
// accepted asset IDs in your own storage. Its zero value is not usable.
type Client struct {
	t         *transport
	projectID string
	Platform  *PlatformClient
}

func New(c Config) (*Client, error) {
	t, e := newTransport(c)
	if e != nil {
		return nil, e
	}
	return &Client{t: t, projectID: c.ProjectID, Platform: &PlatformClient{t: t}}, nil
}
func (c *Client) APIBaseURL() string    { return c.t.apiURL }
func (c *Client) UploadBaseURL() string { return c.t.uploadURL }
func (c *Client) CloseIdleConnections() { c.t.close() }
func (*Client) String() string          { return "kompressr.Client{credentials redacted}" }
func (c *Client) GoString() string      { return c.String() }

// UploadFile streams a regular file without buffering its contents. A successful
// result is acceptance, not readiness. Native file errors can precede dispatch.
func (c *Client) UploadFile(ctx context.Context, path string, o UploadOptions) (UploadAccepted, error) {
	result, err := c.uploadFile(ctx, path, o, nil)
	return result.UploadAccepted, err
}

// UploadFileWithContentType sets a bare media type on the file part.
func (c *Client) UploadFileWithContentType(ctx context.Context, path string, o UploadOptions, contentType string) (UploadAccepted, error) {
	result, err := c.uploadFile(ctx, path, o, &contentType)
	return result.UploadAccepted, err
}

// UploadFileWithRenditions includes available rendition metrics. An empty contentType uses inference.
func (c *Client) UploadFileWithRenditions(ctx context.Context, path string, o UploadOptions, contentType string) (UploadReceipt, error) {
	if contentType == "" {
		return c.uploadFile(ctx, path, o, nil)
	}
	return c.uploadFile(ctx, path, o, &contentType)
}

func (c *Client) uploadFile(ctx context.Context, path string, o UploadOptions, contentType *string) (UploadReceipt, error) {
	if strings.TrimSpace(path) == "" {
		return UploadReceipt{}, invalid("Supply a file path.")
	}
	// Check before opening: opening a named pipe can block before request
	// cancellation starts. Recheck the opened handle below as well.
	before, e := os.Stat(path)
	if e != nil {
		return UploadReceipt{}, e
	}
	if !before.Mode().IsRegular() {
		return UploadReceipt{}, invalid("UploadFile requires a regular file.")
	}
	f, e := os.Open(path)
	if e != nil {
		return UploadReceipt{}, e
	}
	info, e := f.Stat()
	if e != nil {
		f.Close()
		return UploadReceipt{}, e
	}
	if !info.Mode().IsRegular() {
		f.Close()
		return UploadReceipt{}, invalid("UploadFile requires a regular file.")
	}
	return c.uploadReader(ctx, f, info.Size(), filepath.Base(path), o, contentType)
}

// UploadBytes snapshots exactly the supplied slice. Do not concurrently modify
// the slice while this synchronous method copies it.
func (c *Client) UploadBytes(ctx context.Context, b []byte, filename string, o UploadOptions) (UploadAccepted, error) {
	result, err := c.uploadBytes(ctx, b, filename, o, nil)
	return result.UploadAccepted, err
}

// UploadBytesWithContentType sets a bare media type on the file part.
func (c *Client) UploadBytesWithContentType(ctx context.Context, b []byte, filename string, o UploadOptions, contentType string) (UploadAccepted, error) {
	result, err := c.uploadBytes(ctx, b, filename, o, &contentType)
	return result.UploadAccepted, err
}

// UploadBytesWithRenditions includes available rendition metrics. An empty contentType uses inference.
func (c *Client) UploadBytesWithRenditions(ctx context.Context, b []byte, filename string, o UploadOptions, contentType string) (UploadReceipt, error) {
	if contentType == "" {
		return c.uploadBytes(ctx, b, filename, o, nil)
	}
	return c.uploadBytes(ctx, b, filename, o, &contentType)
}

func (c *Client) uploadBytes(ctx context.Context, b []byte, filename string, o UploadOptions, contentType *string) (UploadReceipt, error) {
	copyBytes := bytes.Clone(b)
	return c.uploadReader(ctx, io.NopCloser(bytes.NewReader(copyBytes)), int64(len(copyBytes)), filename, o, contentType)
}

// UploadReader streams exactly size bytes and takes ownership of source, closing
// it on every return path. Close must unblock Read; use a context-aware reader
// for remote/custom sources. The source must remain stable during the call.
func (c *Client) UploadReader(ctx context.Context, source io.ReadCloser, size int64, filename string, o UploadOptions) (UploadAccepted, error) {
	result, err := c.uploadReader(ctx, source, size, filename, o, nil)
	return result.UploadAccepted, err
}

// UploadReaderWithContentType takes ownership of source and sets the file part's bare media type.
func (c *Client) UploadReaderWithContentType(ctx context.Context, source io.ReadCloser, size int64, filename string, o UploadOptions, contentType string) (UploadAccepted, error) {
	result, err := c.uploadReader(ctx, source, size, filename, o, &contentType)
	return result.UploadAccepted, err
}

// UploadReaderWithRenditions includes available rendition metrics. An empty contentType uses inference.
func (c *Client) UploadReaderWithRenditions(ctx context.Context, source io.ReadCloser, size int64, filename string, o UploadOptions, contentType string) (UploadReceipt, error) {
	if contentType == "" {
		return c.uploadReader(ctx, source, size, filename, o, nil)
	}
	return c.uploadReader(ctx, source, size, filename, o, &contentType)
}

func (c *Client) uploadReader(ctx context.Context, source io.ReadCloser, size int64, filename string, o UploadOptions, contentType *string) (UploadReceipt, error) {
	var zero UploadReceipt
	if source == nil {
		return zero, invalid("Supply an upload reader.")
	}
	owner := &onceCloser{ReadCloser: source}
	defer owner.Close()
	if size < 0 || size > MaxAssetID {
		return zero, invalid("Upload size must be a nonnegative safe integer.")
	}
	if strings.TrimSpace(filename) == "" || !utf8.ValidString(filename) || strings.IndexFunc(filename, unicode.IsControl) >= 0 {
		return zero, invalid("Supply a nonempty filename without control characters.")
	}
	var buffer bytes.Buffer
	form := multipart.NewWriter(&buffer)
	if o.Visibility != "" {
		if !validVisibility(o.Visibility) {
			return zero, invalid("Visibility must be public or private.")
		}
		_ = form.WriteField("visibility", string(o.Visibility))
	}
	if o.Quality != "" {
		switch o.Quality {
		case "480p", "720p", "1080p", "4k":
		default:
			return zero, invalid("Unsupported video quality.")
		}
		_ = form.WriteField("kmp-quality", o.Quality)
	}
	if o.OutputFormat != "" {
		switch o.OutputFormat {
		case "webp", "avif", "both":
			_ = form.WriteField("output_format", o.OutputFormat)
		default:
			return zero, invalid("Use webp, avif or both for the output format.")
		}
	}
	for _, bound := range []struct {
		name   string
		pixels int
	}{{"max_width", o.MaxWidth}, {"max_height", o.MaxHeight}} {
		if bound.pixels < 0 || bound.pixels > 2147483647 {
			return zero, invalid("Image bounds must be positive integers of at most 2147483647.")
		}
		if bound.pixels > 0 {
			_ = form.WriteField(bound.name, strconv.Itoa(bound.pixels))
		}
	}
	if o.PrivateURLExpiresIn != 0 {
		if o.PrivateURLExpiresIn < 60 || o.PrivateURLExpiresIn > 604800 {
			return zero, invalid("Private URL lifetime must be between 60 and 604800 seconds.")
		}
		_ = form.WriteField("private_url_expires_in", strconv.Itoa(o.PrivateURLExpiresIn))
	}
	if o.Data != nil {
		d, e := customerData(o.Data, 4096)
		if e != nil {
			return zero, e
		}
		b, e := encodeJSON(d)
		if e != nil {
			return zero, invalid("Customer data cannot be encoded.")
		}
		_ = form.WriteField("data", string(b))
	}
	media, e := uploadContentType(filepath.Base(filename), contentType)
	if e != nil {
		return zero, e
	}
	name := strings.NewReplacer("\\", "\\\\", "\"", "\\\"").Replace(filepath.Base(filename))
	header := make(textproto.MIMEHeader)
	header.Set("Content-Disposition", "form-data; name=\"file\"; filename=\""+name+"\"")
	header.Set("Content-Type", media)
	if _, e := form.CreatePart(header); e != nil {
		return zero, invalid("Cannot create multipart file header.")
	}
	prefix := bytes.Clone(buffer.Bytes())
	buffer.Reset()
	if e := form.Close(); e != nil {
		return zero, invalid("Cannot create multipart closing boundary.")
	}
	suffix := bytes.Clone(buffer.Bytes())
	body := &multipartBody{Reader: io.MultiReader(bytes.NewReader(prefix), &exactReader{r: owner, remaining: size}, bytes.NewReader(suffix)), source: owner}
	r := request{method: "POST", path: "/api/upload", body: body, length: size + int64(len(prefix)+len(suffix)), contentType: form.FormDataContentType(), upload: true, recoverID: true, options: o.RequestOptions}
	if o.Passthrough != nil {
		r.path += "?passthrough=" + strconv.FormatBool(*o.Passthrough)
	}
	return perform(ctx, c.t, r, func(raw json.RawMessage) (UploadReceipt, error) {
		m, e := success(raw)
		if e != nil {
			return zero, e
		}
		result, e := parseUpload(m["data"], true)
		if e != nil {
			return zero, e
		}
		original := result.Passthrough != nil && *result.Passthrough
		if o.Passthrough != nil && *o.Passthrough {
			if !original || result.AssetType != "file" || result.Status != "processed" {
				return zero, badResponse()
			}
		} else if original || result.AssetType == "file" {
			return zero, badResponse()
		}
		if o.Visibility != "" && result.Visibility != o.Visibility {
			return zero, badResponse()
		}
		if v, ok := m["warning"]; ok {
			var warning string
			if json.Unmarshal(v, &warning) == nil {
				result.Warning = warning
			}
		}
		return result, nil
	})
}

type onceCloser struct {
	io.ReadCloser
	once sync.Once
	err  error
}

func (c *onceCloser) Close() error { c.once.Do(func() { c.err = c.ReadCloser.Close() }); return c.err }

const uploadMediaToken = "[-!#$%&'+.^_\x60|~0-9A-Za-z]+"

var uploadMediaType = regexp.MustCompile("^" + uploadMediaToken + "/" + uploadMediaToken + "$")

func uploadContentType(filename string, override *string) (string, error) {
	if override != nil {
		if !uploadMediaType.MatchString(*override) {
			return "", invalid("Supply a bare media type for the file part.")
		}
		return strings.ToLower(*override), nil
	}
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".jpg", ".jpeg":
		return "image/jpeg", nil
	case ".png":
		return "image/png", nil
	case ".webp":
		return "image/webp", nil
	case ".gif":
		return "image/gif", nil
	case ".avif":
		return "image/avif", nil
	default:
		return "application/octet-stream", nil
	}
}

type multipartBody struct {
	io.Reader
	source io.Closer
}

func (b *multipartBody) Close() error { return b.source.Close() }

type exactReader struct {
	r         io.Reader
	remaining int64
}

func (r *exactReader) Read(p []byte) (int, error) {
	if r.remaining == 0 {
		return 0, io.EOF
	}
	if int64(len(p)) > r.remaining {
		p = p[:r.remaining]
	}
	n, e := r.r.Read(p)
	r.remaining -= int64(n)
	if e == io.EOF && r.remaining > 0 {
		e = io.ErrUnexpectedEOF
	}
	return n, e
}
func (c *Client) GetUploadStatus(ctx context.Context, id int64, o RequestOptions) (UploadAsset, error) {
	result, err := c.GetUploadStatusWithRenditions(ctx, id, o)
	return result.UploadAsset, err
}

// GetUploadStatusWithRenditions returns status with the available AVIF size.
func (c *Client) GetUploadStatusWithRenditions(ctx context.Context, id int64, o RequestOptions) (UploadStatus, error) {
	if e := checkID(id); e != nil {
		return UploadStatus{}, e
	}
	return perform(ctx, c.t, request{method: "GET", path: fmt.Sprintf("/api/upload/%d/status", id), options: o}, func(raw json.RawMessage) (UploadStatus, error) {
		d, e := dataEnvelope(raw)
		if e != nil {
			return UploadStatus{}, e
		}
		v, e := parseUploadStatus(d)
		if e == nil && v.ID != id {
			e = badResponse()
		}
		return v, e
	})
}

// WaitUntilReady polls only status. Cancellation never reuploads or rolls back.
func (c *Client) WaitUntilReady(parent context.Context, id int64, o WaitOptions) (UploadAsset, error) {
	result, err := c.WaitUntilReadyWithRenditions(parent, id, o)
	return result.UploadAsset, err
}

// WaitUntilReadyWithRenditions polls until ready and includes the available AVIF size.
func (c *Client) WaitUntilReadyWithRenditions(parent context.Context, id int64, o WaitOptions) (UploadStatus, error) {
	var zero UploadStatus
	if e := checkID(id); e != nil {
		return zero, e
	}
	if parent == nil {
		return zero, invalid("Supply a non-nil context.")
	}
	timeout, e := timeoutValue(o.Timeout, 2*time.Minute)
	if e != nil {
		return zero, e
	}
	interval := o.PollInterval
	if interval == 0 {
		interval = 2 * time.Second
	}
	if interval < 0 || interval > 30*time.Second {
		return zero, invalid("PollInterval must be positive and no greater than 30 seconds.")
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	stopped := func() *Error {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return &Error{Kind: KindTimeout, Code: "WAIT_TIMEOUT", Message: "Waiting timed out; resume status checks with the saved asset ID.", AssetID: id}
		}
		return &Error{Kind: KindCancelled, Code: "WAIT_CANCELLED", Message: "Waiting cancelled; resume status checks with the saved asset ID.", AssetID: id}
	}
	for {
		if ctx.Err() != nil {
			return zero, stopped()
		}
		asset, e := c.GetUploadStatusWithRenditions(ctx, id, RequestOptions{})
		if ctx.Err() != nil {
			return zero, stopped()
		}
		if e != nil {
			var sdkError *Error
			if errors.As(e, &sdkError) {
				copy := *sdkError
				copy.AssetID = id
				return zero, &copy
			}
			return zero, e
		}
		if asset.DeletionStatus != Active {
			return zero, &Error{Kind: KindProcessing, Code: "ASSET_DELETED", Message: "The asset is being deleted or has been deleted.", AssetID: id}
		}
		if asset.Status == Processed {
			if asset.Visibility == Public && asset.CDNURL == "" || asset.Visibility == Private && !asset.CanGeneratePrivateURL {
				e := badResponse()
				e.AssetID = id
				return zero, e
			}
			return asset, nil
		}
		if asset.Status != Pending && asset.Status != Processing {
			return zero, &Error{Kind: KindProcessing, Code: "PROCESSING_FAILED", Message: "Asset processing ended with status " + string(asset.Status) + ".", AssetID: id}
		}
		jitter := min(interval/10, 250*time.Millisecond)
		delay := min(30*time.Second, interval+time.Duration(rand.Int64N(max(int64(jitter), 1))))
		if waitContext(ctx, delay) != nil {
			return zero, stopped()
		}
	}
}
func (c *Client) GeneratePrivateURL(ctx context.Context, id int64, o PrivateURLOptions) (PrivateURL, error) {
	var zero PrivateURL
	if e := checkID(id); e != nil {
		return zero, e
	}
	ttl := o.ExpiresIn
	if ttl == 0 {
		ttl = 3600
	}
	variant := o.Variant
	if ttl < 60 || ttl > 604800 || (variant != "" && variant != "webp" && variant != "avif" && variant != "original") {
		return zero, invalid("Use a supported variant and lifetime from 60 to 604800 seconds.")
	}
	body := map[string]any{"expires_in": ttl}
	if variant != "" {
		body["variant"] = variant
	}
	r, e := jsonRequest("POST", fmt.Sprintf("/api/upload/%d/private-url", id), body, o.RequestOptions)
	if e != nil {
		return zero, e
	}
	r.assetID = id
	return perform(ctx, c.t, r, func(raw json.RawMessage) (PrivateURL, error) {
		d, e := dataEnvelope(raw)
		if e != nil {
			return zero, e
		}
		v, e := parsePrivateURL(d)
		if e == nil && (v.AssetID != id || (variant == "original" && v.Variant != variant)) {
			e = badResponse()
		}
		return v, e
	})
}
func (c *Client) ListUploads(ctx context.Context, o UploadFilters) (Page[UploadAsset], error) {
	return listUploads(ctx, c, o, parseUploadAsset)
}

// ListUploadsWithRenditions lists uploads with their available AVIF sizes.
func (c *Client) ListUploadsWithRenditions(ctx context.Context, o UploadFilters) (Page[UploadStatus], error) {
	return listUploads(ctx, c, o, parseUploadStatus)
}

func listUploads[T any](ctx context.Context, c *Client, o UploadFilters, parse func(json.RawMessage) (T, error)) (Page[T], error) {
	var zero Page[T]
	params, e := pagination(o.PageOptions)
	if e != nil {
		return zero, e
	}
	project := o.ProjectID
	if project == "" {
		project = c.projectID
	}
	if project == "" {
		return zero, invalid("Upload listing requires ProjectID; uploads and asset management need only an API key.")
	}
	if e = checkUUID(project); e != nil {
		return zero, e
	}
	params.Set("project_id", project)
	if o.Visibility != "" {
		if !validVisibility(o.Visibility) {
			return zero, invalid("Invalid visibility filter.")
		}
		params.Set("visibility", string(o.Visibility))
	}
	if o.DeletionStatus != "" {
		if !validDeletion(o.DeletionStatus) {
			return zero, invalid("Invalid deletion filter.")
		}
		params.Set("deletion_status", string(o.DeletionStatus))
	}
	if o.Status != "" || o.StatusCode != 0 {
		if o.Status != "" && o.StatusCode != 0 {
			return zero, invalid("Supply either Status or StatusCode.")
		}
		n := o.StatusCode
		if o.Status != "" {
			n = map[ProcessingStatus]int{Pending: 1, Processing: 2, Processed: 3, Failed: 4, Unprocessable: 5}[o.Status]
		}
		if n < 1 || n > 6 {
			return zero, invalid("Invalid processing status filter.")
		}
		params.Set("status", strconv.Itoa(n))
	}
	if len(o.ExternalID) > 512 || !utf8.ValidString(o.ExternalID) {
		return zero, invalid("ExternalID supports at most 512 UTF-8 bytes.")
	}
	if o.ExternalID != "" {
		params.Set("external_id", o.ExternalID)
	}
	if o.Data != nil {
		data := CustomerData{}
		for k, v := range o.Data {
			data[k] = v
		}
		data, e = customerData(data, 4096)
		if e != nil {
			return zero, e
		}
		for k, v := range data {
			params.Set("data."+k, v.(string))
		}
	}
	return perform(ctx, c.t, request{method: "GET", path: "/api/uploads?" + params.Encode(), options: o.RequestOptions}, func(raw json.RawMessage) (Page[T], error) {
		if _, e := success(raw); e != nil {
			return zero, e
		}
		return parsePage(raw, "data", parse)
	})
}

// IterateUploads lazily retrieves one bounded page at a time. Breaking the range
// stops requests. Concurrent server changes can affect offset pagination.
func (c *Client) IterateUploads(ctx context.Context, o UploadFilters) iter.Seq2[UploadAsset, error] {
	return iterateUploads(ctx, o, c.ListUploads)
}

// IterateUploadsWithRenditions lazily lists uploads with their available AVIF sizes.
func (c *Client) IterateUploadsWithRenditions(ctx context.Context, o UploadFilters) iter.Seq2[UploadStatus, error] {
	return iterateUploads(ctx, o, c.ListUploadsWithRenditions)
}

func iterateUploads[T any](ctx context.Context, o UploadFilters, list func(context.Context, UploadFilters) (Page[T], error)) iter.Seq2[T, error] {
	var zero T
	return func(yield func(T, error) bool) {
		page := o.Page
		if page == 0 {
			page = 1
		}
		for {
			o.Page = page
			result, e := list(ctx, o)
			if e != nil {
				yield(zero, e)
				return
			}
			if result.Page != page || len(result.Data) > result.Limit {
				yield(zero, badResponse())
				return
			}
			for _, row := range result.Data {
				if !yield(row, nil) {
					return
				}
			}
			if len(result.Data) == 0 || int64(result.Page) >= (result.Total+int64(result.Limit)-1)/int64(result.Limit) {
				return
			}
			page++
		}
	}
}
func (c *Client) ListAssets(ctx context.Context, o AssetFilters) (Page[AssetState], error) {
	var zero Page[AssetState]
	params, e := pagination(o.PageOptions)
	if e != nil {
		return zero, e
	}
	if o.DeletionStatus != "" {
		if !validDeletion(o.DeletionStatus) {
			return zero, invalid("Invalid deletion filter.")
		}
		params.Set("deletion_status", string(o.DeletionStatus))
	}
	return perform(ctx, c.t, request{method: "GET", path: "/api/assets?" + params.Encode(), options: o.RequestOptions}, func(raw json.RawMessage) (Page[AssetState], error) { return parsePage(raw, "data", parseAsset) })
}
func (c *Client) GetAsset(ctx context.Context, id int64, o RequestOptions) (AssetState, error) {
	if e := checkID(id); e != nil {
		return AssetState{}, e
	}
	return perform(ctx, c.t, request{method: "GET", path: fmt.Sprintf("/api/assets/%d", id), options: o}, func(raw json.RawMessage) (AssetState, error) {
		v, e := parseAsset(raw)
		if e == nil && v.ID != id {
			e = badResponse()
		}
		return v, e
	})
}
func (c *Client) DeleteAsset(ctx context.Context, id int64, o RequestOptions) (AssetState, error) {
	if e := checkID(id); e != nil {
		return AssetState{}, e
	}
	return perform(ctx, c.t, request{method: "DELETE", path: fmt.Sprintf("/api/assets/%d", id), options: o, assetID: id}, func(raw json.RawMessage) (AssetState, error) {
		v, e := parseAsset(raw)
		if e == nil && (v.ID != id || v.DeletionStatus == Active) {
			e = badResponse()
		}
		return v, e
	})
}
func (c *Client) BulkDeleteAssets(ctx context.Context, ids []int64, o RequestOptions) (BulkDeletion, error) {
	var zero BulkDeletion
	if len(ids) < 1 || len(ids) > 100 {
		return zero, invalid("Select 1 to 100 explicit asset IDs.")
	}
	expected := []int64{}
	seen := map[int64]bool{}
	for _, id := range ids {
		if e := checkID(id); e != nil {
			return zero, e
		}
		if !seen[id] {
			seen[id] = true
			expected = append(expected, id)
		}
	}
	r, e := jsonRequest("POST", "/api/assets/bulk-delete", map[string]any{"asset_ids": ids}, o)
	if e != nil {
		return zero, e
	}
	return perform(ctx, c.t, r, func(raw json.RawMessage) (BulkDeletion, error) { return parseBulk(raw, expected) })
}
