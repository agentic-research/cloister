terraform {
  required_providers {
    google = { source = "hashicorp/google", version = "6.50.0" }
  }
}

provider "google" {
  region       = "us-central1"
  access_token = "placeholder"
}

# A project that the same configuration makes, and two services in it that call
# each other: the project's number, which their addresses have in them, is known
# once it is made (ADR-0074 §4, amendment of 2027-01-01). Read by
# `cloister inspect` from the plan before any of it is made and from the state
# once all of it is. Nothing was asked of Google Cloud: it was applied to a
# program that answers as Google's API does.
resource "google_project" "made" {
  name       = "Made"
  project_id = "made-project"
}

resource "google_cloud_run_v2_service" "ping" {
  project  = google_project.made.project_id
  name     = "ping"
  location = "us-central1"
  template {
    containers {
      image = "us-docker.pkg.dev/made-project/shop/app:1"
      env {
        name  = "PONG"
        value = "https://pong-${google_project.made.number}.us-central1.run.app"
      }
    }
  }
}

resource "google_cloud_run_v2_service" "pong" {
  project  = google_project.made.project_id
  name     = "pong"
  location = "us-central1"
  template {
    containers {
      image = "us-docker.pkg.dev/made-project/shop/app:1"
      env {
        name  = "PING"
        value = "https://ping-${google_project.made.number}.us-central1.run.app"
      }
    }
  }
}
