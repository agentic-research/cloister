# LOWERED. Written by `cloister cluster lower` from cluster.toml, for env "prod".
# "values" as a Cloud Run job. Read it before you apply it.
#
# Its image runs by the digest cluster.toml writes (ADR-0083).
#
# As cluster.toml declares it:
#   - image
#   - args
#   - env EMPTY
#   - env LINES
# Written for this placement:
#   - args[12]: the address of connection "store", in the text cluster.toml gives
#   - args[13]: the address of connection "store", in the text cluster.toml gives
#   - args[14]: the address of connection "store", in the text cluster.toml gives
#   - env TEMPLATE: the address of connection "store", in the text cluster.toml gives
# For you to provide:
#   - var.region: the region it runs in
#   - var.subnetwork: a subnetwork of that region with Private Google Access
#
# Applying this makes the job and does not run it: `gcloud run jobs execute values` does.
#
# Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this
# account's with each call of "store":
# https://docs.cloud.google.com/run/docs/authenticating/service-to-service
#
# Nothing here keeps its program from hosts outside, and cluster.toml does not say that it calls any
# (ADR-0078 §10).
#
# It starts as the user that its image names. Nothing here takes root's rights from an image that
# names none (ADR-0078 §11).

resource "google_service_account" "values" {
  account_id   = "values"
  display_name = "values"
}

resource "google_cloud_run_v2_job" "values" {
  name     = "values"
  location = var.region

  template {
    template {
      service_account = google_service_account.values.email

      # "store" answers only what comes by the project's network.
      vpc_access {
        egress = "ALL_TRAFFIC"

        network_interfaces {
          subnetwork = var.subnetwork
        }
      }

      containers {
        name  = "values"
        image = "us-docker.pkg.dev/example-project/shop/values@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"
        args = [
          "$${var.region}",
          "$$${var.region}",
          "$$$${var.region}",
          "%%{ if true }",
          "%%%{ if true }",
          "%%%%{",
          "a$%%{b",
          "$$",
          "%%",
          "$${}",
          "$$${",
          "%%{",
          "${"$"}${trimprefix(google_cloud_run_v2_service.store.uri, "https://")}",
          "${"$$"}${trimprefix(google_cloud_run_v2_service.store.uri, "https://")}",
          "%${trimprefix(google_cloud_run_v2_service.store.uri, "https://")}{",
          "$HOME",
          "$${HOME}",
          "$${HOME:-x}",
          "$",
          "a$",
          "$(id)",
          "$(",
          "$}",
          "0755",
          "1e3",
          "true",
          "null",
          "~",
          "x: y",
          "#a",
          "// a",
          "/* a */",
          "<<EOF",
          "<<-EOF",
          "[a]",
          "{a: b}",
          "'a'",
          "\"a\"",
          "\\\"",
          " lead",
          "trail ",
          "two\nlines",
          "tab\there",
          "bell\u0007",
          "back\\slash",
          "\\u0041",
          "uni — code ☃",
          "é",
          "\u2028sep",
          "cr\rhere",
          "crlf\r\nhere",
          "a\u0085b",
          "x\u007f",
          "x\u0080",
          "\ufeff",
          "x\ufffe",
          "x😀",
        ]

        env {
          name  = "EMPTY"
          value = ""
        }

        env {
          name  = "TEMPLATE"
          value = "$${var.region} %%{ if true } ${"$"}${google_cloud_run_v2_service.store.uri}"
        }

        env {
          name  = "LINES"
          value = "one\ntwo \\n \"three\"\n"
        }
      }
    }
  }

  depends_on = [google_cloud_run_v2_service_iam_member.values_calls_store]
}

# Connection "store": it may call "store".
resource "google_cloud_run_v2_service_iam_member" "values_calls_store" {
  name     = google_cloud_run_v2_service.store.name
  location = google_cloud_run_v2_service.store.location
  role     = "roles/run.invoker"
  member   = google_service_account.values.member
}
