# LOWERED. Written by `cloister cluster lower` from cluster.toml, for env "prod".
# "sweep" as a Cloud Run job. Read it before you apply it.
#
# Its image runs by the digest cluster.toml writes (ADR-0083).
#
# As cluster.toml declares it:
#   - image
#   - args
#   - its memory limit
# Written for this placement:
#   - args[0]: the address of connection "store", in the text cluster.toml gives
#   - args[1]: the address of connection "ledger", in the text cluster.toml gives
# For you to provide:
#   - var.region: the region it runs in
#   - var.subnetwork: a subnetwork of that region with Private Google Access
#   - the right to read its project, by the Cloud Resource Manager API: the project's number is in the address of "ledger"
#   - the service "shop-ledger", which is "ledger" there, in the same project and region: make it before you apply this
#
# Applying this makes the job and does not run it: `gcloud run jobs execute sweep` does.
#
# Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this
# account's with each call of "store" and "ledger":
# https://docs.cloud.google.com/run/docs/authenticating/service-to-service
#
# Nothing here keeps its program from hosts outside, and cluster.toml does not say that it calls any
# (ADR-0078 §10).
#
# It starts as the user that its image names. Nothing here takes root's rights from an image that
# names none (ADR-0078 §11).

# Its number is in the address of "ledger".
data "google_project" "sweep" {}

resource "google_service_account" "sweep" {
  account_id   = "sweep-cloud-run"
  display_name = "sweep"
}

resource "google_cloud_run_v2_job" "sweep" {
  name     = "sweep"
  location = var.region

  template {
    template {
      service_account = google_service_account.sweep.email

      # "store" and "ledger" answer only what comes by the project's network.
      vpc_access {
        egress = "ALL_TRAFFIC"

        network_interfaces {
          subnetwork = var.subnetwork
        }
      }

      containers {
        name  = "sweep"
        image = "us-docker.pkg.dev/example-project/shop/sweep@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"
        args = [
          "--store=${google_cloud_run_v2_service.store.uri}",
          "--ledger=https://shop-ledger-${data.google_project.sweep.number}.${var.region}.run.app",
        ]

        resources {
          limits = {
            memory = "512Mi"
          }
        }
      }
    }
  }

  depends_on = [
    google_cloud_run_v2_service_iam_member.sweep_calls_store,
    google_cloud_run_v2_service_iam_member.sweep_calls_ledger,
  ]
}

# Connection "store": it may call "store".
resource "google_cloud_run_v2_service_iam_member" "sweep_calls_store" {
  name     = google_cloud_run_v2_service.store.name
  location = google_cloud_run_v2_service.store.location
  role     = "roles/run.invoker"
  member   = google_service_account.sweep.member
}

# Connection "ledger": it may call "ledger".
resource "google_cloud_run_v2_service_iam_member" "sweep_calls_ledger" {
  name     = "shop-ledger"
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.sweep.member
}
