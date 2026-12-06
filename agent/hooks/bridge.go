package hooks

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
)

// Bridge carries each WebSocket connection (the MicroVM's HTTP ingress) to a new TCP connection to target (sshd on loopback), binary
// messages both ways, until either side ends. It is the only way into sshd from outside the guest.
func Bridge(target string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Sec-WebSocket-Key")
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || key == "" {
			http.Error(w, "websocket only", http.StatusBadRequest)
			return
		}
		upstream, err := net.Dial("tcp", target)
		if err != nil {
			http.Error(w, "sshd unavailable", http.StatusBadGateway)
			return
		}
		defer upstream.Close()
		hijacker, ok := w.(http.Hijacker)
		if !ok {
			return
		}
		client, buffered, err := hijacker.Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		accept := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		buffered.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
			base64.StdEncoding.EncodeToString(accept[:]) + "\r\n\r\n")
		if buffered.Flush() != nil {
			return
		}
		frames := &frameWriter{conn: client}
		go func() {
			io.Copy(frames, upstream)
			frames.write(opClose, nil)
			client.Close()
		}()
		readFrames(buffered.Reader, upstream, frames)
	})
}

const (
	opContinuation = 0x0
	opText         = 0x1
	opBinary       = 0x2
	opClose        = 0x8
	opPing         = 0x9
	opPong         = 0xA
)

// readFrames copies the payload of the client's data frames to upstream and answers pings, until a close frame or an error.
func readFrames(in *bufio.Reader, upstream net.Conn, out *frameWriter) {
	defer upstream.(*net.TCPConn).CloseWrite()
	header := make([]byte, 2)
	for {
		if _, err := io.ReadFull(in, header); err != nil {
			return
		}
		opcode, length := header[0]&0x0F, uint64(header[1]&0x7F)
		switch length {
		case 126:
			extended := make([]byte, 2)
			if _, err := io.ReadFull(in, extended); err != nil {
				return
			}
			length = uint64(binary.BigEndian.Uint16(extended))
		case 127:
			extended := make([]byte, 8)
			if _, err := io.ReadFull(in, extended); err != nil {
				return
			}
			length = binary.BigEndian.Uint64(extended)
		}
		var mask []byte
		if header[1]&0x80 != 0 {
			mask = make([]byte, 4)
			if _, err := io.ReadFull(in, mask); err != nil {
				return
			}
		}
		if opcode >= opClose && length > 125 {
			return
		}
		payload := &unmask{reader: io.LimitReader(in, int64(length)), mask: mask}
		switch opcode {
		case opContinuation, opText, opBinary:
			if _, err := io.Copy(upstream, payload); err != nil {
				return
			}
		case opPing:
			data, _ := io.ReadAll(payload)
			out.write(opPong, data)
		case opPong:
			io.Copy(io.Discard, payload)
		default:
			out.write(opClose, nil)
			return
		}
	}
}

// unmask undoes the client's masking of one frame payload.
type unmask struct {
	reader io.Reader
	mask   []byte
	offset int
}

func (u *unmask) Read(p []byte) (int, error) {
	n, err := u.reader.Read(p)
	if u.mask != nil {
		for i := 0; i < n; i++ {
			p[i] ^= u.mask[(u.offset+i)%4]
		}
	}
	u.offset += n
	return n, err
}

// frameWriter sends unmasked frames to the client, one whole frame at a time.
type frameWriter struct {
	conn net.Conn
	lock sync.Mutex
}

func (f *frameWriter) Write(p []byte) (int, error) {
	if err := f.write(opBinary, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (f *frameWriter) write(opcode byte, payload []byte) error {
	header := []byte{0x80 | opcode}
	switch {
	case len(payload) < 126:
		header = append(header, byte(len(payload)))
	case len(payload) <= 0xFFFF:
		header = binary.BigEndian.AppendUint16(append(header, 126), uint16(len(payload)))
	default:
		header = binary.BigEndian.AppendUint64(append(header, 127), uint64(len(payload)))
	}
	f.lock.Lock()
	defer f.lock.Unlock()
	_, err := f.conn.Write(append(header, payload...))
	return err
}
