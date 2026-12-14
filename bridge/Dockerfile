# WhatsApp Bridge für Let's Meet, siehe LIESMICH.md
FROM golang:1.26-alpine AS bau
WORKDIR /quelle
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /bridge .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata
ENV TZ=Europe/Berlin DATEN_ORDNER=/daten HTTP_ADRESSE=:8099
COPY --from=bau /bridge /usr/local/bin/bridge
VOLUME /daten
EXPOSE 8099
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s CMD wget -qO- http://127.0.0.1:8099/gesund || exit 1
ENTRYPOINT ["/usr/local/bin/bridge"]
