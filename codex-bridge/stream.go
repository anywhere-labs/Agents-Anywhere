package main

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	maxMessage = 32 << 20
	chunkSize  = 128 << 10
)

type envelope struct {
	Type    string          `json:"type"`
	Client  string          `json:"client_id"`
	Stream  string          `json:"stream_id"`
	Seq     uint64          `json:"seq_id,omitempty"`
	Cursor  string          `json:"cursor,omitempty"`
	Message json.RawMessage `json:"message,omitempty"`
	Segment *int            `json:"segment_id,omitempty"`
	Count   int             `json:"segment_count,omitempty"`
	Size    int             `json:"message_size_bytes,omitempty"`
	Chunk   []byte          `json:"message_chunk_base64,omitempty"`
}
type stream struct {
	sendMu            sync.Mutex
	closed            bool
	id                string
	conn              *websocket.Conn
	partial           []byte
	next, count, size int
	seq               uint64
}

func read(c *websocket.Conn, v any) error {
	_, data, err := c.Read(context.Background())
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}
func send(c *websocket.Conn, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return c.Write(ctx, websocket.MessageText, data)
}

// Finish any in-flight chunk sequence before closing the old stream.
func (s *stream) stop(host *websocket.Conn) error {
	s.conn.CloseNow()
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	s.closed = true
	return send(host, envelope{Type: "client_closed", Client: s.id, Stream: s.id})
}
func (s *stream) forward(host *websocket.Conn, seq uint64, data []byte) error {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	if s.closed {
		return invalid
	}
	e := envelope{Type: "client_message", Client: s.id, Stream: s.id, Seq: seq, Cursor: s.id + "-" + strconv.FormatUint(seq, 10)}
	if len(data) <= chunkSize {
		e.Message = data
		return send(host, e)
	}
	e.Type = "client_message_chunk"
	e.Size = len(data)
	e.Count = (len(data) + chunkSize - 1) / chunkSize
	for i := 0; i < e.Count; i++ {
		e.Segment = &i
		e.Chunk = data[i*chunkSize : min(len(data), (i+1)*chunkSize)]
		if err := send(host, e); err != nil {
			return err
		}
	}
	return nil
}

var invalid = errors.New("invalid remote control message")

func (s *stream) deliver(e envelope) error {
	switch e.Type {
	case "server_message":
		if s.next != 0 || len(e.Message) > maxMessage || len(e.Message) == 0 {
			return invalid
		}
		return send(s.conn, e.Message)
	case "server_message_chunk":
		if s.next == 0 {
			s.seq, s.count, s.size = e.Seq, e.Count, e.Size
		}
		if e.Segment == nil || *e.Segment != s.next || e.Seq != s.seq || e.Count != s.count || e.Size != s.size ||
			s.count <= s.next || s.size > maxMessage || len(e.Chunk) == 0 || len(s.partial)+len(e.Chunk) > s.size {
			return invalid
		}
		s.partial = append(s.partial, e.Chunk...)
		s.next++
		if s.next == s.count {
			if len(s.partial) != s.size || !json.Valid(s.partial) {
				return invalid
			}
			data := s.partial
			s.next = 0
			s.partial = nil
			return send(s.conn, json.RawMessage(data))
		}
	}
	return nil
}
