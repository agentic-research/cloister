# LOWERED. Written by `cloister cluster lower` from cluster.toml, for env "prod".
# "stock" as a Cloud Run service. Read it before you apply it.
#
# Its image runs by the digest cluster.toml writes (ADR-0083).
#
# As cluster.toml declares it:
#   - image
# Written for this placement:
#   - env PRICES: the address of connection "prices", in the text cluster.toml gives
# For you to provide:
#   - var.region: the region it runs in
#   - var.subnetwork: a subnetwork of that region with Private Google Access
#   - the right to read its project, by the Cloud Resource Manager API: the project's number is in the address of "prices"
#
# It is reached from inside the project's network alone (expose = "cluster"), by the accounts that
# are granted roles/run.invoker on it. Its declared callers: "prices".
#
# Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this
# account's with each call of "prices":
# https://docs.cloud.google.com/run/docs/authenticating/service-to-service
#
# Nothing here keeps its program from hosts outside, and cluster.toml does not say that it calls any
# (ADR-0078 §10).
#
# It starts as the user that its image names. Nothing here takes root's rights from an image that
# names none (ADR-0078 §11).

# Its number is in the address of "prices".
data "google_project" "stock" {}

resource "google_service_account" "stock" {
  account_id   = "stock-cloud-run"
  display_name = "stock"
}

resource "google_cloud_run_v2_service" "stock" {
  name     = "stock"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    service_account = google_service_account.stock.email

    # "prices" answers only what comes by the project's network.
    vpc_access {
      egress = "ALL_TRAFFIC"

      network_interfaces {
        subnetwork = var.subnetwork
      }
    }

    containers {
      name  = "stock"
      image = "us-docker.pkg.dev/example-project/shop/stock@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"

      ports {
        name           = "h2c"
        container_port = 50051
      }

      env {
        name  = "PRICES"
        value = "prices-${data.google_project.stock.number}.${var.region}.run.app:443"
      }
    }
  }
}

# Connection "prices": it may call "prices".
resource "google_cloud_run_v2_service_iam_member" "stock_calls_prices" {
  name     = google_cloud_run_v2_service.prices.name
  location = google_cloud_run_v2_service.prices.location
  role     = "roles/run.invoker"
  member   = google_service_account.stock.member
}
