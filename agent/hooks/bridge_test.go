package hooks

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A WebSocket client as the host's websocat is one: masked frames out, unmasked frames in.
type client struct {
	conn   net.Conn
	reader *bufio.Reader
}

func dial(t *testing.T, server *httptest.Server) client {
	t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	// RFC 6455's own example nonce, whose accept value the RFC gives.
	nonce := base64.StdEncoding.EncodeToString([]byte("the sample nonce"))
	io.WriteString(conn, "GET / HTTP/1.1\r\nHost: guest\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"+
		"Sec-WebSocket-Key: "+nonce+"\r\nX-aws-proxy-port: 8022\r\n\r\n")
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != 101 || response.Header.Get("Sec-WebSocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatalf("handshake %d %v", response.StatusCode, response.Header)
	}
	return client{conn, reader}
}

func (c client) send(t *testing.T, first byte, payload []byte) {
	t.Helper()
	mask := []byte{1, 2, 3, 4}
	frame := []byte{first}
	switch {
	case len(payload) < 126:
		frame = append(frame, 0x80|byte(len(payload)))
	case len(payload) <= 0xFFFF:
		frame = binary.BigEndian.AppendUint16(append(frame, 0x80|126), uint16(len(payload)))
	default:
		frame = binary.BigEndian.AppendUint64(append(frame, 0x80|127), uint64(len(payload)))
	}
	frame = append(frame, mask...)
	for i, b := range payload {
		frame = append(frame, b^mask[i%4])
	}
	if _, err := c.conn.Write(frame); err != nil {
		t.Fatal(err)
	}
}

// receive reads one frame: its opcode and payload.
func (c client) receive(t *testing.T) (byte, []byte) {
	t.Helper()
	header := make([]byte, 2)
	if _, err := io.ReadFull(c.reader, header); err != nil {
		t.Fatal(err)
	}
	if header[1]&0x80 != 0 {
		t.Fatal("a server frame is never masked")
	}
	length := uint64(header[1])
	switch length {
	case 126:
		extended := make([]byte, 2)
		io.ReadFull(c.reader, extended)
		length = uint64(binary.BigEndian.Uint16(extended))
	case 127:
		extended := make([]byte, 8)
		io.ReadFull(c.reader, extended)
		length = binary.BigEndian.Uint64(extended)
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.reader, payload); err != nil {
		t.Fatal(err)
	}
	return header[0] & 0x0F, payload
}

// echo is a stand-in for sshd that returns what it receives and reports when its input ended.
func echo(t *testing.T) (string, chan struct{}) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	ended := make(chan struct{}, 4)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				io.Copy(conn, conn)
				ended <- struct{}{}
				conn.Close()
			}()
		}
	}()
	return listener.Addr().String(), ended
}

func TestTheBridgeCarriesBinaryMessagesBothWaysOfAnyLength(t *testing.T) {
	target, _ := echo(t)
	server := httptest.NewServer(Bridge(target))
	defer server.Close()
	c := dial(t, server)
	for _, size := range []int{5, 300, 70000} {
		message := bytes.Repeat([]byte("ssh!"), size)[:size]
		c.send(t, 0x82, message)
		var received []byte
		for len(received) < size {
			opcode, payload := c.receive(t)
			if opcode != opBinary {
				t.Fatalf("opcode %d", opcode)
			}
			received = append(received, payload...)
		}
		if !bytes.Equal(received, message) {
			t.Fatalf("%d bytes carried wrong", size)
		}
	}
	// A message split in fragments arrives whole.
	c.send(t, 0x02, []byte("SSH-2.0-"))
	c.send(t, 0x80, []byte("x\r\n"))
	var received []byte
	for len(received) < 11 {
		_, payload := c.receive(t)
		received = append(received, payload...)
	}
	if string(received) != "SSH-2.0-x\r\n" {
		t.Fatalf("fragments %q", received)
	}
}

func TestTheBridgeAnswersPingsAndEndsTheSshConnectionWhenTheClientCloses(t *testing.T) {
	target, ended := echo(t)
	server := httptest.NewServer(Bridge(target))
	defer server.Close()
	c := dial(t, server)
	c.send(t, 0x89, []byte("alive?"))
	if opcode, payload := c.receive(t); opcode != opPong || string(payload) != "alive?" {
		t.Fatalf("pong %d %q", opcode, payload)
	}
	c.send(t, 0x88, nil)
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the connection to sshd outlived the WebSocket")
	}
}

func TestTheBridgeRefusesAnythingButAWebSocket(t *testing.T) {
	target, _ := echo(t)
	server := httptest.NewServer(Bridge(target))
	defer server.Close()
	response, err := http.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("status %d", response.StatusCode)
	}
}
