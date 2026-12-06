# The AWS deploy check's fixture image (MOTIR-10011). One image for both shapes:
# ECS runs the HTTP server as it is; Lambda runs it through the Lambda Web
# Adapter, an extension that turns invocations into HTTP requests on $PORT.
# A function release hands the process secret ARNs, not values, so the image's
# entrypoint (entrypoint.mjs) loads them before the server starts.
# Built by `pnpm hosting:deploy-check push` with `--build-arg RELEASE=1|2`, so the
# two releases are different digests that answer differently.
ARG LAMBDA_WEB_ADAPTER=public.ecr.aws/awsguru/aws-lambda-adapter:0.9.1
FROM ${LAMBDA_WEB_ADAPTER} AS adapter

FROM node:22-slim
COPY --from=adapter /lambda-adapter /opt/extensions/lambda-adapter
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.mjs environment.mjs entrypoint.mjs ./
# Amazon RDS's CA bundle (MOTIR-12561). The connection URL Motir writes says
# sslmode=require, which node-postgres verifies as verify-full, and an RDS
# server certificate chains to Amazon's own RDS roots rather than to a CA Node
# trusts. Fetched at build so a rebuild picks up new roots; world-readable,
# because Lambda runs the image as a non-root user and ADD writes 0600.
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-global-bundle.pem
RUN chmod 0644 /app/rds-global-bundle.pem && grep -q 'BEGIN CERTIFICATE' /app/rds-global-bundle.pem
ARG RELEASE=1
ENV MOTIR_FIXTURE_RELEASE=${RELEASE} \
    PORT=8080 \
    AWS_LWA_PORT=8080 \
    AWS_LWA_READINESS_CHECK_PATH=/health \
    NODE_EXTRA_CA_CERTS=/app/rds-global-bundle.pem
EXPOSE 8080
# The entrypoint loads the secrets a function release names by ARN, then runs
# the CMD (the manifest's startCommand). Off a function release it adds nothing.
ENTRYPOINT ["node", "entrypoint.mjs"]
CMD ["node", "server.mjs"]
