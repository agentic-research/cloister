terraform {
  required_providers {
    google = { source = "hashicorp/google", version = "6.50.0" }
  }
}

provider "google" {
  project      = "example-project"
  region       = "us-central1"
  access_token = "placeholder"
}

# Programs on Cloud Run that are given the addresses of others, by what each
# address is made of: a name, the number of a project and a region (ADR-0074 §4,
# amendment of 2027-01-01). Read by `cloister inspect` from the plan before any
# of it is made, from the state once all of it is (both without late.tf), and
# from the plan that then adds late.tf. Nothing was asked of Google Cloud: it was
# applied to a program that answers as Google's API does, which chose each
# project's number, and the part of each service's other address that Google
# would choose.

variable "region" {
  type    = string
  default = "us-central1"
}

variable "project_number" {
  type    = string
  default = "123456789012"
}

data "google_project" "this" {}

data "google_project" "other" {
  project_id = "other-project"
}

# A service that another configuration makes.
data "google_cloud_run_v2_service" "ledger" {
  name     = "ledger"
  location = var.region
}

data "google_secret_manager_secret" "pin" {
  secret_id = "pin"
}

locals {
  image = "us-docker.pkg.dev/example-project/shop/app:1"
}

resource "google_cloud_run_v2_service" "server" {
  name     = "server"
  location = var.region
  template {
    containers {
      image = local.image
      env {
        name  = "CALLER"
        value = "https://caller-${data.google_project.this.number}.${var.region}.run.app"
      }
    }
  }
}

# One of the same name in another region, and one in another project.
resource "google_cloud_run_v2_service" "server_eu" {
  name     = "server"
  location = "europe-west1"
  template {
    containers {
      image = local.image
    }
  }
}

resource "google_cloud_run_v2_service" "server_other" {
  project  = "other-project"
  name     = "server"
  location = var.region
  template {
    containers {
      image = local.image
    }
  }
}

# A name that ends in a number, as an address of one does.
resource "google_cloud_run_v2_service" "shop_2" {
  name     = "shop-2"
  location = var.region
  template {
    containers {
      image = local.image
    }
  }
}

resource "google_cloud_run_service" "first" {
  name     = "first"
  location = var.region
  template {
    spec {
      containers {
        image = local.image
      }
    }
  }
}

resource "google_cloud_run_v2_service" "caller" {
  name     = "caller"
  location = var.region
  template {
    containers {
      image = local.image
      args  = ["--server=server-${data.google_project.this.number}.${var.region}.run.app:443", "--last"]
      env {
        name  = "BY_DATA"
        value = "https://server-${data.google_project.this.number}.${var.region}.run.app"
      }
      env {
        name  = "BY_VAR"
        value = "https://server-${var.project_number}.${var.region}.run.app/v1"
      }
      env {
        name  = "BY_URI"
        value = google_cloud_run_v2_service.server.uri
      }
      env {
        name  = "OTHER_REGION"
        value = "https://server-${data.google_project.this.number}.europe-west1.run.app"
      }
      env {
        name  = "OTHER_PROJECT"
        value = "https://server-${data.google_project.other.number}.${var.region}.run.app"
      }
      env {
        name  = "UNKNOWN_PROJECT"
        value = "https://server-555555555555.${var.region}.run.app"
      }
      env {
        name  = "TAGGED"
        value = "https://canary---server-${data.google_project.this.number}.${var.region}.run.app"
      }
      env {
        name  = "NUMBERED"
        value = "https://shop-2-${data.google_project.this.number}.${var.region}.run.app"
      }
      env {
        name  = "FIRST_VERSION"
        value = "https://first-${data.google_project.this.number}.${var.region}.run.app"
      }
      env {
        name  = "READ"
        value = data.google_cloud_run_v2_service.ledger.uri
      }
      env {
        name  = "READ_BY_NUMBER"
        value = "https://ledger-${data.google_project.this.number}.${var.region}.run.app"
      }
      env {
        name  = "ITSELF"
        value = "https://caller-${data.google_project.this.number}.${var.region}.run.app"
      }
      env {
        name  = "LATE"
        value = "https://late-${data.google_project.this.number}.${var.region}.run.app"
      }
      env {
        name = "PIN"
        value_source {
          secret_key_ref {
            secret  = data.google_secret_manager_secret.pin.name
            version = "latest"
          }
        }
      }
      env {
        name = "PIN_BY_NUMBER"
        value_source {
          secret_key_ref {
            secret  = "projects/${data.google_project.this.number}/secrets/pin"
            version = "latest"
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_job" "nightly" {
  name     = "nightly"
  location = var.region
  template {
    template {
      containers {
        image = local.image
        env {
          name  = "SERVER"
          value = "https://server-${data.google_project.this.number}.${var.region}.run.app"
        }
      }
    }
  }
}
