# LOWERED. Written by `cloister cluster lower` from cluster.toml, for env "prod".
# "store" as a Cloud Run service. Read it before you apply it.
#
# Its image runs by the digest cluster.toml writes (ADR-0083).
#
# As cluster.toml declares it:
#   - image
#   - args
#   - env MODE
#   - its cpu limit
#   - its memory limit
# Written for this placement:
#   - env RATES_URL: the address of connection "rates"
# Nothing written here:
#   - env PORT: Cloud Run sets it itself, to 8080
# For you to provide:
#   - var.region: the region it runs in
#   - the right to read project "other-project", by the Cloud Resource Manager API: its number is in the address of the service "rates". Where you have none, name the project by that number in cluster.toml
#   - from the owner of Cloud Run service "rates" in us-central1 of project "other-project": roles/run.invoker on it for google_service_account.store.member, unless anyone may call it
#   - env PIN: version 3 of secret "store-pin" in Secret Manager. Its value is not in cluster.toml
#   - env RATES_KEY: the latest version of secret "projects/other-project/secrets/rates-key" in Secret Manager, read when an instance starts. Its value is not in cluster.toml
#
# It is reached from inside the project's network alone (expose = "cluster"), by the accounts that
# are granted roles/run.invoker on it. Its declared callers: "web", "sweep", and "values".
#
# Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this
# account's with each call of the service "rates":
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

# Its number is in the address of the service "rates".
data "google_project" "store_other-project" {
  project_id = "other-project"
}

resource "google_service_account" "store" {
  account_id   = "store-cloud-run"
  display_name = "store"
}

resource "google_secret_manager_secret_iam_member" "store" {
  for_each  = toset(["store-pin", "projects/other-project/secrets/rates-key"])
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.store.member
}

resource "google_cloud_run_v2_service" "store" {
  name     = "store"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    service_account = google_service_account.store.email

    containers {
      name  = "store"
      image = "us-docker.pkg.dev/example-project/shop/store@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"
      args  = ["--listen", "0.0.0.0:8080"]

      ports {
        name           = "http1"
        container_port = 8080
      }

      env {
        name  = "MODE"
        value = "full"
      }

      env {
        name = "PIN"

        value_source {
          secret_key_ref {
            secret  = "store-pin"
            version = "3"
          }
        }
      }

      env {
        name = "RATES_KEY"

        value_source {
          secret_key_ref {
            secret  = "projects/other-project/secrets/rates-key"
            version = "latest"
          }
        }
      }

      env {
        name  = "RATES_URL"
        value = "https://rates-${data.google_project.store_other-project.number}.us-central1.run.app"
      }

      # With cpu_idle it has a CPU only while it answers, as a service with no limits does.
      resources {
        cpu_idle = true
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.store]
}
