# Lab runtime: same OS family as the build host (Ubuntu 24.04) so host-built native modules load.
# Node is bind-mounted from the host (the same binary the tests and the daemon build use).
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      iproute2 procps ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV PATH=/opt/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
