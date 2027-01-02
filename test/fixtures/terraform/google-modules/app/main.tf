# A program, the one it calls, a job, and a secret.
variable "name" {
  type = string
}

variable "image" {
  type = string
}

variable "mode" {
  type = string
}

# One that the module's caller leaves as it is.
variable "level" {
  type    = string
  default = "info"
}

variable "banner" {
  type = string
}

variable "motd" {
  type = string
}

variable "password" {
  type = string
}

# What its caller writes out, and the module calls sensitive.
variable "phrase" {
  type      = string
  sensitive = true
}

variable "first" {
  type = string
}

variable "settings" {
  type = object({ mode = string, size = string })
}

variable "peers" {
  type = map(string)
}

variable "secret" {
  type = string
}

variable "more" {
  type = map(string)
}

locals {
  path = "/v1"
}

data "google_project" "this" {}

resource "google_service_account" "api" {
  account_id = "${var.name}-api"
}

resource "google_secret_manager_secret" "pin" {
  secret_id = "${var.name}-pin"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret" "several" {
  for_each  = toset(["c", "d"])
  secret_id = "pin-${each.key}"
  replication {
    auto {}
  }
}

module "store" {
  source   = "./store"
  name     = "${var.name}-store"
  image    = var.image
  location = "us-central1"
  mode     = var.mode
}

resource "google_cloud_run_v2_service_iam_member" "api_calls_store" {
  name     = module.store.name
  location = "us-central1"
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.api.email}"
}

resource "google_cloud_run_v2_service" "api" {
  name     = "${var.name}-api"
  location = "us-central1"
  template {
    service_account = google_service_account.api.email
    containers {
      image = var.image
      env {
        name  = "LITERAL"
        value = "plain"
      }
      env {
        name  = "GIVEN_LITERAL"
        value = var.mode
      }
      env {
        name  = "DEFAULT"
        value = var.level
      }
      env {
        name  = "GIVEN_VARIABLE"
        value = var.banner
      }
      env {
        name  = "GIVEN_LOCAL"
        value = var.motd
      }
      env {
        name  = "GIVEN_URL"
        value = var.first
      }
      env {
        name  = "GIVEN_URL_PATH"
        value = "${var.first}/v1"
      }
      env {
        name  = "GIVEN_ELEMENT"
        value = var.settings.mode
      }
      env {
        name  = "GIVEN_PEER_URL"
        value = var.peers["first"]
      }
      env {
        name  = "GIVEN_PEER_NOTE"
        value = var.peers.note
      }
      env {
        name  = "COMPOSED"
        value = "${var.mode}-${var.level}"
      }
      env {
        name  = "STORE_URL"
        value = module.store.url
      }
      env {
        name  = "STORE_URL_PATH"
        value = "${module.store.url}${local.path}"
      }
      env {
        name  = "STORE_MODE"
        value = module.store.mode
      }
      env {
        name  = "STORE_BY_NUMBER"
        value = "https://${module.store.name}-${data.google_project.this.number}.us-central1.run.app"
      }
      env {
        name = "PIN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.pin.id
            version = "latest"
          }
        }
      }
      env {
        name = "PIN_BY_SECRET_ID"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.pin.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "PIN_C"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.several["c"].name
            version = "latest"
          }
        }
      }
      env {
        name = "GIVEN_PIN"
        value_source {
          secret_key_ref {
            secret  = var.secret
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = var.more
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }
}

# One with values that are sensitive.
resource "google_cloud_run_v2_service" "hidden" {
  name     = "${var.name}-hidden"
  location = "us-central1"
  template {
    containers {
      image = var.image
      env {
        name  = "LITERAL"
        value = "plain"
      }
      env {
        name  = "GIVEN_LITERAL"
        value = var.mode
      }
      env {
        name  = "PASSWORD"
        value = var.password
      }
      env {
        name  = "PHRASE"
        value = var.phrase
      }
      env {
        name  = "STORE_URL"
        value = module.store.url
      }
      env {
        name = "PIN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.pin.id
            version = "latest"
          }
        }
      }
      env {
        name = "PIN_BY_SECRET_ID"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.pin.secret_id
            version = "latest"
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_job" "nightly" {
  name     = "${var.name}-nightly"
  location = "us-central1"
  template {
    template {
      containers {
        image = var.image
        args  = ["--mode", var.mode]
        env {
          name  = "API_URL"
          value = google_cloud_run_v2_service.api.uri
        }
      }
    }
  }
}

output "url" {
  value = google_cloud_run_v2_service.api.uri
}

output "store_url" {
  value = module.store.url
}

output "mode" {
  value = var.mode
}

output "first" {
  value = var.first
}

output "all" {
  value = { url = google_cloud_run_v2_service.api.uri, note = "a-note" }
}
