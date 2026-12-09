FROM python:3.12.14-slim
ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    SEMGREP_ENABLE_VERSION_CHECK=0 SEMGREP_SEND_METRICS=off
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
RUN python -m pip install --no-cache-dir --upgrade "pip==26.3"
ARG SEMGREP_VERSION=1.188.0
RUN python -m venv --without-pip /opt/semgrep \
    && python -m pip --python /opt/semgrep install --no-cache-dir "semgrep==${SEMGREP_VERSION}" \
    && ln -s /opt/semgrep/bin/semgrep /usr/local/bin/semgrep
ARG CHECKOV_VERSION=3.4.14
RUN python -m venv --without-pip /opt/checkov \
    && python -m pip --python /opt/checkov install --no-cache-dir "checkov==${CHECKOV_VERSION}" \
    && ln -s /opt/checkov/bin/checkov /usr/local/bin/checkov
WORKDIR /opt/agent-assurance
COPY runner.py service.py ./
COPY dashboard ./dashboard
COPY assets/humbler-header.png ./assets/humbler-header.png
RUN install -d -o 65532 -g 65532 /data
USER 65532:65532
ENTRYPOINT ["python", "/opt/agent-assurance/runner.py"]
CMD ["--workspace", "/workspace"]
