variable "image" {
  type = string
}

variable "secret" {
  type = string
}

resource "google_cloud_run_v2_service" "app" {
  name     = "app"
  location = "us-central1"
  template {
    containers {
      image = var.image
      env {
        name = "DB_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = var.secret
            version = "latest"
          }
        }
      }
      env {
        name  = "LEVEL"
        value = "info"
      }
      env {
        name  = "EMPTY"
        value = ""
      }
    }
  }
}
