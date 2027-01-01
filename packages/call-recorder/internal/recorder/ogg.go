package recorder

import (
	"encoding/binary"
	"errors"
	"os"
)

// WARNING: Pion v4.2.3 starts at granule 1 with 80 ms pre-skip. RTP has no lead-in. See https://www.rfc-editor.org/rfc/rfc7845#section-4.1
type opusStream struct {
	file   *os.File
	last   []byte
	offset int64
}

func (s *opusStream) Write(p []byte) (int, error) {
	if len(p) < 28 || string(p[:4]) != "OggS" {
		return 0, errors.New("invalid Ogg page")
	}
	page := append([]byte(nil), p...)
	payload := 27 + int(page[26])
	if payload >= len(page) {
		return 0, errors.New("missing Ogg payload")
	}
	switch binary.LittleEndian.Uint32(page[18:]) {
	case 0:
		if len(page) < payload+12 {
			return 0, errors.New("invalid Opus header")
		}
		binary.LittleEndian.PutUint16(page[payload+10:], 0)
	case 1:
		return s.writePage(page)
	default:
		samples := packetSamples(page[payload:])
		if samples == 0 {
			return 0, errors.New("invalid Opus duration")
		}
		pos := binary.LittleEndian.Uint64(page[6:])
		binary.LittleEndian.PutUint64(page[6:], pos-1+samples)
		s.last = page
	}
	setCRC(page)
	return s.writePage(page)
}

func (s *opusStream) writePage(page []byte) (int, error) {
	n, err := s.file.Write(page)
	s.offset += int64(n)
	return n, err
}

func (s *opusStream) Close() error {
	var err error
	if len(s.last) > 0 {
		s.last[5] |= 4
		setCRC(s.last)
		_, err = s.file.WriteAt(s.last, s.offset-int64(len(s.last)))
	}
	return errors.Join(err, s.file.Close())
}

// RFC 6716 section 3.1, in 48 kHz samples.
func packetSamples(b []byte) uint64 {
	if len(b) == 0 {
		return 0
	}
	config := b[0] >> 3
	var frame uint64
	switch {
	case config < 12:
		frame = [4]uint64{480, 960, 1920, 2880}[config%4]
	case config < 16:
		frame = 480 << (config % 2)
	default:
		frame = 120 << (config % 4)
	}
	count := uint64(1)
	switch b[0] & 3 {
	case 1, 2:
		count = 2
	case 3:
		if len(b) < 2 {
			return 0
		}
		count = uint64(b[1] & 63)
	}
	if frame*count > 5760 {
		return 0
	}
	return frame * count
}

// Ogg uses the non-reflected CRC in RFC 3533 section 6.
func setCRC(page []byte) {
	clear(page[22:26])
	var crc uint32
	for _, b := range page {
		crc ^= uint32(b) << 24
		for range 8 {
			if crc&0x80000000 != 0 {
				crc = crc<<1 ^ 0x04c11db7
			} else {
				crc <<= 1
			}
		}
	}
	binary.LittleEndian.PutUint32(page[22:], crc)
}
