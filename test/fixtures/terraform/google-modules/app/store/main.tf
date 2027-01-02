# One program.
variable "name" {
  type = string
}

variable "image" {
  type = string
}

variable "location" {
  type = string
}

variable "mode" {
  type    = string
  default = "steady"
}

resource "google_cloud_run_v2_service" "this" {
  name     = var.name
  location = var.location
  template {
    containers {
      image = var.image
      env {
        name  = "LITERAL"
        value = "plain"
      }
      env {
        name  = "MODE"
        value = var.mode
      }
      env {
        name  = "LOCATION"
        value = var.location
      }
    }
  }
}

output "url" {
  value = google_cloud_run_v2_service.this.uri
}

output "name" {
  value = google_cloud_run_v2_service.this.name
}

output "mode" {
  value = var.mode
}
