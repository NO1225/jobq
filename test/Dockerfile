# The throwaway container for the Linux-only tests (the worker's
# kill paths): they send signals, so never run them as a real machine user. See docs/development.md, Tests.
FROM node:24-bookworm
RUN apt-get -qq update && apt-get -qq install -y --no-install-recommends curl procps git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git config --system user.email t@t && git config --system user.name t && git config --system init.defaultBranch main
