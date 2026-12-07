FROM python:3.12-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN apt-get update && apt-get install -y --no-install-recommends curl postgresql-client \
    && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --uid 10001 marketmind
WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY --chown=marketmind:marketmind . .
RUN chmod +x scripts/*.sh
USER marketmind

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD [ "sh", "-c", "[ \"$ROLE\" != \"api\" ] || curl -fsS http://localhost:${PORT:-8000}/health || exit 1" ]
ENTRYPOINT ["scripts/entrypoint.sh"]
CMD ["api"]
