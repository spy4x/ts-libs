# The image of the `garage` service in `.woodpecker.yml` (#937): the pinned Garage image that
# `infra/compose.integration.yml` runs, with its config (`garage.toml`, the same lines as the
# compose file's `garage-config`) baked in, because a Woodpecker service takes no config file.
# The key, the bucket and the secrets stay out: the service passes them as environment variables,
# as the compose file does. The base image has no shell, so there is no `RUN`.
#
# Rebuild it when the Garage version or the config changes, from the repository root of a
# checkout of `main`, with a Docker Hub login for the account that owns `antonshubin/ts-libs-ci`,
# then raise the `-N` suffix and pin the digest `docker push` prints in the `garage` service:
#
#   docker build -f infra/ci/garage.dockerfile -t antonshubin/ts-libs-ci:garage-v2.4.1-1 infra/ci
#   docker push antonshubin/ts-libs-ci:garage-v2.4.1-1
FROM dxflrs/garage:v2.4.1@sha256:9c96caa2612d3411acc5b0e6701fb238dbfba33e533a6d7d3d811a4b12d0d020

COPY garage.toml /etc/garage.toml

CMD ["/garage", "server", "--single-node", "--default-bucket"]
