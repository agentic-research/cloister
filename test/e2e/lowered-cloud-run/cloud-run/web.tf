# LOWERED. Written by `cloister cluster lower` from cluster.toml, for env "prod".
# "web" as a Cloud Run service. Read it before you apply it.
#
# Its image runs by the digest cluster.toml writes (ADR-0083).
#
# As cluster.toml declares it:
#   - image
#   - command
#   - args
# Written for this placement:
#   - args[1]: the address of connection "store", in the text cluster.toml gives
#   - env STORE_URL: the address of connection "store", with "/v1" appended
#   - env FIRST_PAGE: the address of connection "store", in the text cluster.toml gives
# For you to provide:
#   - var.region: the region it runs in
#   - var.subnetwork: a subnetwork of that region with Private Google Access
#
# Anyone may call it (expose = "edge"). To let only the accounts that are granted
# roles/run.invoker on it call it, remove invoker_iam_disabled.
#
# Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this
# account's with each call of "store":
# https://docs.cloud.google.com/run/docs/authenticating/service-to-service
#
# It calls hosts outside (outside = "any"), and all that it sends leaves by that subnetwork, so its
# network needs a way out, such as a Cloud NAT gateway.
#
# It starts as the user that its image names. Nothing here takes root's rights from an image that
# names none (ADR-0078 §11).

resource "google_service_account" "web" {
  account_id   = "shop-web"
  display_name = "shop-web"
}

resource "google_cloud_run_v2_service" "web" {
  name                 = "shop-web"
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_ALL"
  invoker_iam_disabled = true

  template {
    service_account = google_service_account.web.email

    # "store" answers only what comes by the project's network.
    vpc_access {
      egress = "ALL_TRAFFIC"

      network_interfaces {
        subnetwork = var.subnetwork
      }
    }

    containers {
      name    = "web"
      image   = "us-docker.pkg.dev/example-project/shop/web@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"
      command = ["/web"]
      args = [
        "--store",
        "${trimprefix(google_cloud_run_v2_service.store.uri, "https://")}:443",
        "--name",
        "the \"shop\"",
      ]

      ports {
        name           = "h2c"
        container_port = 9000
      }

      env {
        name  = "STORE_URL"
        value = "${google_cloud_run_v2_service.store.uri}/v1"
      }

      env {
        name  = "FIRST_PAGE"
        value = "${google_cloud_run_v2_service.store.uri}/v1/items?page=1"
      }
    }
  }

  depends_on = [google_cloud_run_v2_service_iam_member.web_calls_store]
}

# Connection "store": it may call "store".
resource "google_cloud_run_v2_service_iam_member" "web_calls_store" {
  name     = google_cloud_run_v2_service.store.name
  location = google_cloud_run_v2_service.store.location
  role     = "roles/run.invoker"
  member   = google_service_account.web.member
}
