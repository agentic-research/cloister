# LOWERED. Written by `cloister cluster lower` from cluster.toml, for env "prod".
# "orders" as a Cloud Run service. Read it before you apply it.
#
# Its image runs by the digest cluster.toml writes (ADR-0083).
#
# As cluster.toml declares it:
#   - image
#   - args
# Written for this placement:
#   - args[1]: the address of connection "orders-db", in the text cluster.toml gives
#   - env DB_HOST: the address of connection "orders-db", in the text cluster.toml gives
#   - env DB_PORT: the address of connection "orders-db", in the text cluster.toml gives
# For you to provide:
#   - var.region: the region it runs in
#   - var.subnetwork: a subnetwork of that region, in the network that has a private address for Cloud SQL instance "example-project:us-central1:orders"
#   - local.cloud_sql_hosts["example-project:us-central1:orders"]: that instance's address there, or a name for it
#   - env DB_PASSWORD: version 2 of secret "orders-db-password" in Secret Manager. Its value is not in cluster.toml
#
# It is reached from inside the project's network alone (expose = "cluster"), by the accounts that
# are granted roles/run.invoker on it. Its declared callers: none.
#
# Nothing here keeps its program from hosts outside, and cluster.toml does not say that it calls any
# (ADR-0078 §10).
#
# It starts as the user that its image names. Nothing here takes root's rights from an image that
# names none (ADR-0078 §11).

resource "google_service_account" "orders" {
  account_id   = "orders"
  display_name = "orders"
}

resource "google_secret_manager_secret_iam_member" "orders" {
  for_each  = toset(["orders-db-password"])
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.orders.member
}

resource "google_cloud_run_v2_service" "orders" {
  name     = "orders"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    service_account = google_service_account.orders.email

    # It dials Cloud SQL instance "example-project:us-central1:orders" at a private address.
    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"

      network_interfaces {
        subnetwork = var.subnetwork
      }
    }

    containers {
      name  = "orders"
      image = "us-docker.pkg.dev/example-project/shop/orders@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"
      args = [
        "--database",
        "postgres://orders@${local.cloud_sql_hosts["example-project:us-central1:orders"]}:5432/orders",
      ]

      ports {
        name           = "http1"
        container_port = 8080
      }

      env {
        name  = "DB_HOST"
        value = local.cloud_sql_hosts["example-project:us-central1:orders"]
      }

      env {
        name  = "DB_PORT"
        value = "5432"
      }

      env {
        name = "DB_PASSWORD"

        value_source {
          secret_key_ref {
            secret  = "orders-db-password"
            version = "2"
          }
        }
      }
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.orders]
}
