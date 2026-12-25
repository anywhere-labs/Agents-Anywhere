# MeshCall Router v0.5.3 for the AA v3 Alpha stack (static Go binary from GitHub Release with SHA-256 verification).
FROM alpine:3.21 AS fetch
ARG MESHCALL_VERSION=0.5.3
ARG TARGETARCH
RUN set -eux; \
    case "$TARGETARCH" in amd64|arm64) arch="$TARGETARCH" ;; *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; esac; \
    apk add --no-cache curl tar; \
    cd /tmp; \
    tarball="meshcall-router_${MESHCALL_VERSION}_linux_${arch}.tar.gz"; \
    base="https://github.com/t4wefan/meshcall/releases/download/v${MESHCALL_VERSION}"; \
    curl -fsSL --retry 3 -o "$tarball" "${base}/${tarball}"; \
    curl -fsSL --retry 3 -o checksums.txt "${base}/checksums.txt"; \
    grep "  ${tarball}\$" checksums.txt | sha256sum -c -; \
    tar -xzf "$tarball"; \
    install -m 0755 meshcall-router /meshcall-router; \
    /meshcall-router -version

FROM scratch
COPY --from=fetch /meshcall-router /meshcall-router
USER 65532:65532
EXPOSE 8765
ENTRYPOINT ["/meshcall-router"]
CMD ["-host", "0.0.0.0", "-port", "8765"]
