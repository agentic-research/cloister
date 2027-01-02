# LOWERED. Written by `cloister cluster lower` from cluster.toml, for env "prod".
# "prices" as a Cloud Run service. Read it before you apply it.
#
# Its image runs by the digest cluster.toml writes (ADR-0083).
#
# As cluster.toml declares it:
#   - image
# Written for this placement:
#   - env STOCK: the address of connection "stock", in the text cluster.toml gives
#   - env RATES: the address of connection "rates", in the text cluster.toml gives
# For you to provide:
#   - var.region: the region it runs in
#   - var.subnetwork: a subnetwork of that region with Private Google Access
#   - the right to read its project, by the Cloud Resource Manager API: the project's number is in the address of "stock"
#   - from the owner of Cloud Run service "rates" in us-central1 of the project whose number is 210987654321: roles/run.invoker on it for google_service_account.prices.member, unless anyone may call it
#
# It is reached from inside the project's network alone (expose = "cluster"), by the accounts that
# are granted roles/run.invoker on it. Its declared callers: "stock".
#
# Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this
# account's with each call of "stock" and the service "rates":
# https://docs.cloud.google.com/run/docs/authenticating/service-to-service
# A service that anyone may call asks for none.
#
# cluster.toml does not say from where the service "rates" may be reached. One whose ingress is
# internal takes only what comes by a network that it counts as its own. So a call of such a one has
# to leave by that network, through a vpc_access with egress = "ALL_TRAFFIC" and a subnetwork of it:
# https://docs.cloud.google.com/run/docs/securing/ingress
#
# Nothing here keeps its program from hosts outside, and cluster.toml does not say that it calls any
# other (ADR-0078 §10).
#
# It starts as the user that its image names. Nothing here takes root's rights from an image that
# names none (ADR-0078 §11).

# Its number is in the address of "stock".
data "google_project" "prices" {}

resource "google_service_account" "prices" {
  account_id   = "prices"
  display_name = "prices"
}

resource "google_cloud_run_v2_service" "prices" {
  name     = "prices"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    service_account = google_service_account.prices.email

    # "stock" answers only what comes by the project's network.
    vpc_access {
      egress = "ALL_TRAFFIC"

      network_interfaces {
        subnetwork = var.subnetwork
      }
    }

    containers {
      name  = "prices"
      image = "us-docker.pkg.dev/example-project/shop/prices@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"

      ports {
        name           = "h2c"
        container_port = 50051
      }

      env {
        name  = "STOCK"
        value = "stock-${data.google_project.prices.number}.${var.region}.run.app:443"
      }

      env {
        name  = "RATES"
        value = "rates-210987654321.us-central1.run.app"
      }
    }
  }
}

# Connection "stock": it may call "stock".
resource "google_cloud_run_v2_service_iam_member" "prices_calls_stock" {
  name     = google_cloud_run_v2_service.stock.name
  location = google_cloud_run_v2_service.stock.location
  role     = "roles/run.invoker"
  member   = google_service_account.prices.member
}
