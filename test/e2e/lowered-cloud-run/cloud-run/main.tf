# Its operator's own, beside the files that `cloister cluster lower` wrote.

terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "6.50.0"
    }
  }
}

provider "google" {
  project = "example-project"
}

variable "region" {
  type = string
}

variable "subnetwork" {
  type = string
}

# Another configuration made this one.
data "google_sql_database_instance" "orders" {
  name = "orders"
}

# Where each database that Cloud SQL runs is in the network, by its connection
# name.
locals {
  cloud_sql_hosts = {
    "example-project:us-central1:orders" = data.google_sql_database_instance.orders.private_ip_address
  }
}
