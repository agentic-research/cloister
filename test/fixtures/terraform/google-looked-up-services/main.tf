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

# Programs on Cloud Run that call services which other configurations make, by
# what this one looks up of them (ADR-0069 §1, amendment of 2027-01-02). Read by
# `cloister inspect` from the plan before any of it is made, and from the state
# once all of it is. Nothing was asked of Google Cloud: it was applied to a
# program that answers as Google's API does, has the services that are looked up,
# and chose each project's number and a part of each service's address.

# Another team's, in a project of its own.
data "google_cloud_run_v2_service" "rates" {
  project  = "other-project"
  name     = "rates"
  location = "us-central1"
}

# One that is looked up by its project's number.
data "google_cloud_run_v2_service" "quotes" {
  project  = "210987654321"
  name     = "quotes"
  location = "us-central1"
}

# One that takes only what comes by its project's network.
data "google_cloud_run_v2_service" "books" {
  name     = "books"
  location = "us-central1"
}

# One like it, by the first version of Cloud Run's API.
data "google_cloud_run_service" "first" {
  name     = "first"
  location = "us-central1"
}

# One that is looked up once another is made, so the first plan has only its name.
data "google_cloud_run_v2_service" "later" {
  name       = "later"
  location   = "us-central1"
  depends_on = [google_cloud_run_v2_service.store]
}

# One that is made here as well.
data "google_cloud_run_v2_service" "store" {
  name     = google_cloud_run_v2_service.store.name
  location = google_cloud_run_v2_service.store.location
}

locals {
  image = "us-docker.pkg.dev/example-project/shop/app:1"
}

resource "google_cloud_run_v2_service" "store" {
  name     = "store"
  location = "us-central1"
  template {
    containers {
      image = local.image
    }
  }
}

resource "google_cloud_run_v2_service" "web" {
  name     = "web"
  location = "us-central1"
  template {
    containers {
      image = local.image
      args  = ["--rates=${trimprefix(data.google_cloud_run_v2_service.rates.uri, "https://")}:443"]
      env {
        name  = "RATES_URL"
        value = data.google_cloud_run_v2_service.rates.uri
      }
      env {
        name  = "RATES_BY_NUMBER"
        value = "https://rates-210987654321.us-central1.run.app/v1"
      }
      env {
        name  = "QUOTES_URL"
        value = data.google_cloud_run_v2_service.quotes.uri
      }
      env {
        name  = "BOOKS_URL"
        value = data.google_cloud_run_v2_service.books.urls[0]
      }
      env {
        name  = "FIRST_URL"
        value = data.google_cloud_run_service.first.status[0].url
      }
      env {
        name  = "LATER_URL"
        value = data.google_cloud_run_v2_service.later.uri
      }
      env {
        name  = "STORE_URL"
        value = data.google_cloud_run_v2_service.store.uri
      }
      # One that is not looked up.
      env {
        name  = "PRICES_URL"
        value = "https://prices-444444444444.us-central1.run.app"
      }
      # Something else of one that is.
      env {
        name  = "BOOKS_IMAGE"
        value = data.google_cloud_run_v2_service.books.template[0].containers[0].image
      }
    }
    vpc_access {
      egress = "ALL_TRAFFIC"
      network_interfaces {
        subnetwork = "inside"
      }
    }
  }
}

# One that sends nothing by a network.
resource "google_cloud_run_v2_job" "nightly" {
  name     = "nightly"
  location = "us-central1"
  template {
    template {
      containers {
        image = local.image
        env {
          name  = "BOOKS_URL"
          value = data.google_cloud_run_v2_service.books.uri
        }
        env {
          name  = "RATES_URL"
          value = data.google_cloud_run_v2_service.rates.uri
        }
      }
    }
  }
}
