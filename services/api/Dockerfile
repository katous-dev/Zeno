FROM golang:1.27.5-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY db db
COPY internal internal
COPY pkg pkg
COPY cmd cmd
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false -o /out/ ./cmd/api ./cmd/ops ./cmd/seed
FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /out/ /bin/
USER 65532:65532
EXPOSE 4000
ENTRYPOINT ["/bin/api"]
