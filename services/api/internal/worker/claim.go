package worker

import (
	"context"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"zeno.local/api/internal/queries"
)

type Job = queries.OutboxJob
type Queue struct {
	Pool     *pgxpool.Pool
	Owner    string
	Handlers map[string]Adapter
	Alert    func(uuid.UUID)
	Wake     chan struct{}
}

func New(pool *pgxpool.Pool) *Queue {
	return &Queue{Pool: pool, Owner: uuid.NewString(), Handlers: map[string]Adapter{}, Wake: make(chan struct{}, 1)}
}
func Enqueue(ctx context.Context, tx pgx.Tx, workspace, aggregate uuid.UUID, topic string, generation int64) error {
	if topic == "" || aggregate == uuid.Nil || generation < 1 {
		return errors.New("invalid intent")
	}
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	return queries.New(tx).Enqueue(ctx, queries.EnqueueParams{ID: id, WorkspaceID: pgtype.UUID{Bytes: workspace, Valid: workspace != uuid.Nil}, AggregateID: aggregate, Topic: topic, Generation: generation, DedupeKey: fmt.Sprintf("%s/%s/%s/%d", topic, workspace, aggregate, generation), Payload: []byte("{}")})
}
func (q *Queue) Claim(ctx context.Context) (Job, error) {
	topics := make([]string, 0, len(q.Handlers))
	for k := range q.Handlers {
		topics = append(topics, k)
	}
	return queries.New(q.Pool).Claim(ctx, queries.ClaimParams{Topics: topics, Worker: q.Owner})
}
