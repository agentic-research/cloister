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

# Programs on Cloud Run and the databases that Cloud SQL runs for them, where
# other configurations made the databases and this one looks them up (ADR-0069
# §1, amendment of 2027-01-01). Read by `cloister inspect` from the plan before
# any of it is made, and from the state once all of it is. Nothing was asked of
# Google Cloud: it was applied to a program that answers as Google's API does,
# which chose each address.

data "google_sql_database_instance" "orders" {
  name = "orders"
}

data "google_sql_database_instance" "ledger" {
  name    = "ledger"
  project = "other-project"
}

# "orders" once more, as two files of one module may each look it up.
data "google_sql_database_instance" "again" {
  name = "orders"
}

# The address of each, by its connection name.
locals {
  cloud_sql = {
    "example-project:us-central1:orders" = data.google_sql_database_instance.orders.private_ip_address
    "other-project:us-central1:ledger"   = data.google_sql_database_instance.ledger.private_ip_address
  }
}

# At its private address, which is in its network, with the port apart.
resource "google_cloud_run_v2_service" "api" {
  name     = "api"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    containers {
      image = "example.com/api:1"
      args  = ["--history=${data.google_sql_database_instance.again.private_ip_address}:5432"]
      env {
        name  = "DB_HOST"
        value = local.cloud_sql["example-project:us-central1:orders"]
      }
      env {
        name  = "DB_PORT"
        value = "5432"
      }
    }
    vpc_access {
      network_interfaces {
        subnetwork = "inside"
      }
    }
  }
}

# Inside a longer text, with its port.
resource "google_cloud_run_v2_service" "books" {
  name     = "books"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    containers {
      image = "example.com/books:1"
      env {
        name  = "LEDGER_DSN"
        value = "app@tcp(${local.cloud_sql["other-project:us-central1:ledger"]}:3306)/books"
      }
    }
    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        subnetwork = "inside"
      }
    }
  }
}

# By its connection name, as a library that dials it itself takes it.
resource "google_cloud_run_v2_job" "report" {
  name     = "report"
  location = "us-central1"
  template {
    template {
      containers {
        image = "example.com/report:1"
        env {
          name  = "INSTANCE_CONNECTION_NAME"
          value = data.google_sql_database_instance.orders.connection_name
        }
      }
    }
  }
}
