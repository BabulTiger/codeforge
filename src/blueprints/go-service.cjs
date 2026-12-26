'use strict';
/** codeforge blueprint — Go HTTP service (standard library only): router, in-memory store, handlers, tests. */
const U = require('../util.cjs');
const H = require('./helpers.cjs');

const ID = 'go-service';

function generate(spec = {}) {
  const name = U.slug(spec.name || 'service').replace(/-/g, '');
  const mod = spec.module || `example.com/${U.slug(spec.name || 'service')}`;
  const ent = (spec.entities && spec.entities[0]) || { name: 'Item', table: 'items', fields: [{ name: 'Title', type: 'string', required: true }, { name: 'Price', type: 'number' }, { name: 'Active', type: 'boolean' }] };
  const E = U.pascal(ent.name);
  const fieldLines = ent.fields.map((f) => `\t${U.pascal(f.name)} ${H.goType(f)} \`json:"${U.snake(f.name)}"\``).join('\n');
  const copyLines = ent.fields.map((f) => `\tcur.${U.pascal(f.name)} = patch.${U.pascal(f.name)}`).join('\n');
  const files = [];
  const add = (path, content) => files.push({ path, content });

  add('go.mod', `module ${mod}\n\ngo 1.23\n`);
  add('.gitignore', H.gitignore(['*.exe', 'bin/', 'coverage.out']));
  add('cmd/server/main.go', `// Command server starts the ${name} HTTP service.
package main

import (
	"log"
	"net/http"
	"os"
	"time"

	"${mod}/internal/api"
	"${mod}/internal/store"
)

func main() {
	addr := os.Getenv("ADDR")
	if addr == "" {
		addr = ":8080"
	}
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.NewRouter(store.New${E}Store()),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
	}
	log.Printf("${name} listening on %s", addr)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}
}
`);
  add(`internal/store/${U.snake(ent.name)}.go`, `// Package store holds the in-memory ${E} repository.
package store

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sort"
	"sync"
	"time"
)

// ${E} is the persisted record shape.
type ${E} struct {
	ID        string    \`json:"id"\`
${fieldLines}
	CreatedAt time.Time \`json:"created_at"\`
	UpdatedAt time.Time \`json:"updated_at"\`
}

// ErrNotFound is returned when a record id does not exist.
var ErrNotFound = errors.New("not found")

// ${E}Store is a concurrency-safe in-memory repository.
type ${E}Store struct {
	mu   sync.RWMutex
	rows map[string]${E}
}

func New${E}Store() *${E}Store {
	return &${E}Store{rows: make(map[string]${E})}
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *${E}Store) List(limit, offset int) ([]${E}, int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	all := make([]${E}, 0, len(s.rows))
	for _, r := range s.rows {
		all = append(all, r)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].CreatedAt.Before(all[j].CreatedAt) })
	total := len(all)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	return all[offset:end], total
}

func (s *${E}Store) Get(id string) (${E}, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	r, ok := s.rows[id]
	if !ok {
		return ${E}{}, ErrNotFound
	}
	return r, nil
}

func (s *${E}Store) Create(r ${E}) ${E} {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	r.ID = newID()
	r.CreatedAt = now
	r.UpdatedAt = now
	s.rows[r.ID] = r
	return r
}

func (s *${E}Store) Update(id string, patch ${E}) (${E}, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, ok := s.rows[id]
	if !ok {
		return ${E}{}, ErrNotFound
	}
${copyLines}
	cur.UpdatedAt = time.Now().UTC()
	s.rows[id] = cur
	return cur, nil
}

func (s *${E}Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.rows[id]; !ok {
		return ErrNotFound
	}
	delete(s.rows, id)
	return nil
}
`);
  add(`internal/api/router.go`, `// Package api wires HTTP routes to the store.
package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"${mod}/internal/store"
)

type server struct {
	store *store.${E}Store
}

// NewRouter builds the HTTP handler for the service.
func NewRouter(st *store.${E}Store) http.Handler {
	s := &server{store: st}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, http.StatusOK, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /api/${ent.table}", s.list)
	mux.HandleFunc("POST /api/${ent.table}", s.create)
	mux.HandleFunc("GET /api/${ent.table}/{id}", s.get)
	mux.HandleFunc("DELETE /api/${ent.table}/{id}", s.remove)
	return mux
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code, "message": message}})
}

func (s *server) list(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	if offset < 0 {
		offset = 0
	}
	items, total := s.store.List(limit, offset)
	writeJSON(w, http.StatusOK, map[string]any{"data": items, "meta": map[string]int{"total": total, "limit": limit, "offset": offset}})
}

func (s *server) create(w http.ResponseWriter, r *http.Request) {
	var in store.${E}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "Request body is not valid JSON")
		return
	}
	out := s.store.Create(in)
	writeJSON(w, http.StatusCreated, map[string]any{"data": out})
}

func (s *server) get(w http.ResponseWriter, r *http.Request) {
	row, err := s.store.Get(r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not_found", "record not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": row})
}

func (s *server) remove(w http.ResponseWriter, r *http.Request) {
	if err := s.store.Delete(r.PathValue("id")); errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not_found", "record not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
`);
  add(`internal/store/${U.snake(ent.name)}_test.go`, `package store

import "testing"

func TestCreateGetDelete(t *testing.T) {
	s := New${E}Store()
	row := s.Create(${E}{${U.pascal(ent.fields[0].name)}: "sample"})
	if row.ID == "" {
		t.Fatal("expected generated id")
	}
	got, err := s.Get(row.ID)
	if err != nil || got.ID != row.ID {
		t.Fatalf("get failed: %v", err)
	}
	if err := s.Delete(row.ID); err != nil {
		t.Fatalf("delete failed: %v", err)
	}
	if _, err := s.Get(row.ID); err == nil {
		t.Fatal("expected ErrNotFound after delete")
	}
}

func TestListPagination(t *testing.T) {
	s := New${E}Store()
	for i := 0; i < 5; i++ {
		s.Create(${E}{})
	}
	items, total := s.List(2, 1)
	if total != 5 || len(items) != 2 {
		t.Fatalf("expected total 5 and 2 items, got total=%d items=%d", total, len(items))
	}
}
`);
  add('Dockerfile', `FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY . .
RUN CGO_ENABLED=0 go build -o /out/server ./cmd/server

FROM gcr.io/distroless/static-debian12 AS run
COPY --from=build /out/server /server
EXPOSE 8080
USER nonroot:nonroot
ENTRYPOINT ["/server"]
`);
  add('README.md', H.readme({
    name, description: spec.description || `${name} — Go HTTP service using only the standard library (net/http 1.22+ routing), in-memory store, tests.`,
    commands: ['go test ./...', 'go run ./cmd/server'], scripts: [],
    structure: ['cmd/server/main.go         server entry', 'internal/store/            concurrency-safe in-memory store + tests', 'internal/api/router.go     routes + JSON helpers', 'Dockerfile                 distroless multi-stage build'],
    notes: ['Uses Go 1.22+ pattern routing (GET /api/items/{id}) — no third-party router', 'ADDR env var controls listen address (default :8080)'],
  }));
  return { files, commands: ['go test ./...'], notes: ['Standard library only; Go 1.23.'] };
}

module.exports = { id: ID, name: 'Go HTTP service', description: 'Go 1.23 standard-library HTTP API: net/http pattern routing, sync store, tests, distroless Dockerfile.', detect: /golang|\bgo (service|api|module)\b/i, kind: 'backend', language: 'go', generate };
