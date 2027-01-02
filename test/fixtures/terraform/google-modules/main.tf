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

# Programs on Cloud Run that modules make, and ones that are made several times
# over, with each way in which one takes a value from another (ADR-0073,
# amendment of 2027-01-02). Read by `cloister inspect` from the plan before any
# of it is made, and from the state once all of it is. Nothing was asked of
# Google Cloud: it was applied to a program that answers as Google's API does,
# and chose each project's number and a part of each service's address.

variable "banner" {
  type    = string
  default = "the-banner-of-the-root"
}

variable "password" {
  type      = string
  default   = "FIXTURE-SENSITIVE-VALUE"
  sensitive = true
}

locals {
  image = "us-docker.pkg.dev/example-project/shop/app:1"
  motd  = "a-text-of-a-local"
}

resource "google_secret_manager_secret" "shared" {
  secret_id = "shared-pin"
  replication {
    auto {}
  }
}

# One that the others call.
resource "google_cloud_run_v2_service" "first" {
  name     = "first"
  location = "us-central1"
  template {
    containers {
      image = local.image
    }
  }
}

# A module that is called once.
module "app" {
  source   = "./app"
  name     = "shop"
  image    = local.image
  mode     = "plain"
  banner   = var.banner
  motd     = local.motd
  password = var.password
  phrase   = "FIXTURE-SENSITIVE-LITERAL"
  first    = google_cloud_run_v2_service.first.uri
  settings = { mode = "plain", size = "small" }
  peers    = { first = google_cloud_run_v2_service.first.uri, note = "a-note" }
  secret   = google_secret_manager_secret.shared.id
  more     = { MORE_LITERAL = "one", MORE_BANNER = var.banner }
}

# One that is called for each region, one that is called twice, and one that
# only calls another.
module "regional" {
  source   = "./app/store"
  for_each = { "eu.1" = "europe-west1", us = "us-central1" }
  name     = "regional-${each.value}"
  image    = local.image
  location = each.value
}

module "twice" {
  source   = "./app/store"
  count    = 2
  name     = "twice-${count.index}"
  image    = local.image
  location = "us-central1"
  mode     = "given"
}

module "wrapped" {
  source = "./wrapped"
  image  = local.image
}

# Programs that are made several times over.
resource "google_secret_manager_secret" "each" {
  for_each  = toset(["a", "b"])
  secret_id = "pin-${each.key}"
  replication {
    auto {}
  }
}

resource "google_cloud_run_v2_service" "pair" {
  for_each = toset(["a", "b"])
  name     = "pair-${each.key}"
  location = "us-central1"
  template {
    containers {
      image = local.image
    }
  }
}

resource "google_cloud_run_v2_service" "worker" {
  for_each = toset(["a", "b"])
  name     = "worker-${each.key}"
  location = "us-central1"
  template {
    containers {
      image = local.image
      env {
        name  = "LITERAL"
        value = "plain"
      }
      env {
        name  = "KEY"
        value = each.key
      }
      env {
        name  = "FIRST_URL"
        value = google_cloud_run_v2_service.first.uri
      }
      env {
        name  = "PAIR_URL"
        value = google_cloud_run_v2_service.pair[each.key].uri
      }
      env {
        name  = "PAIR_B_URL"
        value = google_cloud_run_v2_service.pair["b"].uri
      }
      env {
        name = "OWN_PIN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.each[each.key].id
            version = "latest"
          }
        }
      }
      env {
        name = "PIN_A"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.each["a"].id
            version = "latest"
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_job" "batch" {
  count    = 2
  name     = "batch-${count.index}"
  location = "us-central1"
  template {
    template {
      containers {
        image = local.image
        env {
          name  = "LITERAL"
          value = "plain"
        }
        env {
          name  = "INDEX"
          value = count.index
        }
        env {
          name  = "WORKER_URL"
          value = google_cloud_run_v2_service.worker["a"].uri
        }
      }
    }
  }
}

# One that calls what the modules make, and what is made several times over.
resource "google_cloud_run_v2_service" "last" {
  name     = "last"
  location = "us-central1"
  template {
    containers {
      image = local.image
      env {
        name  = "APP_URL"
        value = module.app.url
      }
      env {
        name  = "STORE_URL"
        value = module.app.store_url
      }
      env {
        name  = "APP_MODE"
        value = module.app.mode
      }
      env {
        name  = "APP_FIRST"
        value = module.app.first
      }
      env {
        name  = "APP_OBJECT_URL"
        value = module.app.all.url
      }
      env {
        name  = "APP_OBJECT_NOTE"
        value = module.app.all.note
      }
      env {
        name  = "EU_URL"
        value = module.regional["eu.1"].url
      }
      env {
        name  = "TWICE_URL"
        value = module.twice[0].url
      }
      env {
        name  = "WRAPPED_URL"
        value = module.wrapped.url
      }
      env {
        name  = "WORKER_URL"
        value = google_cloud_run_v2_service.worker["a"].uri
      }
      env {
        name  = "WORKER_PATH"
        value = "${google_cloud_run_v2_service.worker["a"].uri}/jobs"
      }
      env {
        name  = "WORKER_URLS"
        value = join(",", [for w in google_cloud_run_v2_service.worker : w.uri])
      }
      env {
        name  = "A_WORKER_URL"
        value = values(google_cloud_run_v2_service.worker)[0].uri
      }
      env {
        name  = "REGIONAL_URLS"
        value = join(",", [for m in module.regional : m.url])
      }
      env {
        name  = "BATCH_NAME"
        value = google_cloud_run_v2_job.batch[0].name
      }
      env {
        name  = "BATCH_NAMES"
        value = join(",", google_cloud_run_v2_job.batch[*].name)
      }
      env {
        name  = "UPPER"
        value = upper("plain")
      }
      env {
        name  = "JSON"
        value = jsonencode({ mode = "plain" })
      }
      env {
        name  = "CONDITIONAL"
        value = var.banner == "" ? "a" : "b"
      }
      env {
        name  = "TEMPLATE"
        value = "a-${"b"}"
      }
      env {
        name  = "WORKSPACE"
        value = terraform.workspace
      }
      env {
        name  = "PATH_HERE"
        value = basename(path.module)
      }
    }
  }
}
