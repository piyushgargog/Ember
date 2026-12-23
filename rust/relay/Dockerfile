# Ember reminder relay. Build from rust/:  docker build -f relay/Dockerfile -t ember-relay .
# The image holds no key or secret: every setting comes from the environment at `docker run` (see rust/README.md).
FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY . .
RUN cargo build --release --locked -p ember-relay && mkdir /data

FROM gcr.io/distroless/cc-debian12:nonroot
LABEL org.opencontainers.image.source="https://github.com/piyushgargog/Ember" \
      org.opencontainers.image.description="Ember's optional self-hosted relay: encrypted reminder pushes and Drive wake signals. Holds no vault key." \
      org.opencontainers.image.licenses="LicenseRef-Ember"
COPY --from=build /src/target/release/ember-relay /usr/local/bin/ember-relay
COPY --from=build --chown=65532:65532 /data /data
ENV EMBER_RELAY_LISTEN=0.0.0.0:8090 \
    EMBER_RELAY_STATE=/data/relay-state.json
VOLUME /data
EXPOSE 8090
USER nonroot
ENTRYPOINT ["/usr/local/bin/ember-relay"]
