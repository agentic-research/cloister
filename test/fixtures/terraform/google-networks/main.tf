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

# Programs on Cloud Run that are given an address that takes only what comes by
# a network, in each way that one of them may state what it sends by one
# (ADR-0074 §4, amendment of 2027-01-01). Read by `cloister inspect` from the
# plan before any of it is made, and from the state once all of it is. Nothing
# was asked of Google Cloud: it was applied to a program that answers as
# Google's API does, which chose each address.

variable "egress" {
  default = "ALL_TRAFFIC"
}

variable "hidden" {
  default   = "ALL_TRAFFIC"
  sensitive = true
}

# What is made with it is known only after apply.
resource "terraform_data" "egress" {
  input = "ALL_TRAFFIC"
}

# What they are given the address of: four services and two databases.
resource "google_cloud_run_v2_service" "store" {
  name     = "store"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    containers {
      image = "example.com/store:1"
    }
  }
}

resource "google_cloud_run_v2_service" "behind" {
  name     = "behind"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  template {
    containers {
      image = "example.com/behind:1"
    }
  }
}

resource "google_cloud_run_v2_service" "open" {
  name     = "open"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/open:1"
    }
  }
}

resource "google_cloud_run_service" "older_store" {
  name     = "older-store"
  location = "us-central1"
  metadata {
    annotations = {
      "run.googleapis.com/ingress" = "internal"
    }
  }
  template {
    spec {
      containers {
        image = "example.com/older-store:1"
      }
    }
  }
}

data "google_sql_database_instance" "orders" {
  name = "orders"
}

resource "google_sql_database_instance" "made" {
  name             = "made"
  region           = "us-central1"
  database_version = "POSTGRES_17"
  settings {
    tier = "db-f1-micro"
    ip_configuration {
      ipv4_enabled    = false
      private_network = "projects/example-project/global/networks/default"
    }
  }
}

# Nothing it sends goes by a network.
resource "google_cloud_run_v2_service" "by_none" {
  name     = "by-none"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-none:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
      env {
        name  = "BEHIND_URL"
        value = google_cloud_run_v2_service.behind.uri
      }
      env {
        name  = "OPEN_URL"
        value = google_cloud_run_v2_service.open.uri
      }
      env {
        name  = "OLDER_URL"
        value = google_cloud_run_service.older_store.status[0].url
      }
      env {
        name  = "DB_HOST"
        value = data.google_sql_database_instance.orders.private_ip_address
      }
      env {
        name  = "MADE_HOST"
        value = google_sql_database_instance.made.private_ip_address
      }
    }
  }
}

# What it sends to a private address does.
resource "google_cloud_run_v2_service" "by_private" {
  name     = "by-private"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-private:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
      env {
        name  = "BEHIND_URL"
        value = google_cloud_run_v2_service.behind.uri
      }
      env {
        name  = "OPEN_URL"
        value = google_cloud_run_v2_service.open.uri
      }
      env {
        name  = "OLDER_URL"
        value = google_cloud_run_service.older_store.status[0].url
      }
      env {
        name  = "DB_HOST"
        value = data.google_sql_database_instance.orders.private_ip_address
      }
      env {
        name  = "MADE_HOST"
        value = google_sql_database_instance.made.private_ip_address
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

# All of it does.
resource "google_cloud_run_v2_service" "by_all" {
  name     = "by-all"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-all:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
      env {
        name  = "BEHIND_URL"
        value = google_cloud_run_v2_service.behind.uri
      }
      env {
        name  = "OPEN_URL"
        value = google_cloud_run_v2_service.open.uri
      }
      env {
        name  = "OLDER_URL"
        value = google_cloud_run_service.older_store.status[0].url
      }
      env {
        name  = "DB_HOST"
        value = data.google_sql_database_instance.orders.private_ip_address
      }
      env {
        name  = "MADE_HOST"
        value = google_sql_database_instance.made.private_ip_address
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

# The setting is not written.
resource "google_cloud_run_v2_service" "by_default" {
  name     = "by-default"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-default:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
    }
    vpc_access {
      network_interfaces {
        subnetwork = "inside"
      }
    }
  }
}

resource "google_cloud_run_v2_service" "by_connector" {
  name     = "by-connector"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-connector:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
    }
    vpc_access {
      connector = "projects/example-project/locations/us-central1/connectors/inside"
      egress    = "ALL_TRAFFIC"
    }
  }
}

resource "google_cloud_run_v2_service" "by_variable" {
  name     = "by-variable"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-variable:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
    }
    vpc_access {
      egress = var.egress
      network_interfaces {
        subnetwork = "inside"
      }
    }
  }
}

resource "google_cloud_run_v2_service" "by_hidden" {
  name     = "by-hidden"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-hidden:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
    }
    vpc_access {
      egress = var.hidden
      network_interfaces {
        subnetwork = "inside"
      }
    }
  }
}

resource "google_cloud_run_v2_service" "by_later" {
  name     = "by-later"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-later:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
    }
    vpc_access {
      egress = terraform_data.egress.output
      network_interfaces {
        subnetwork = "inside"
      }
    }
  }
}

# The plan's configuration shows nothing of what a dynamic block writes.
resource "google_cloud_run_v2_service" "by_block" {
  name     = "by-block"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-block:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
    }
    dynamic "vpc_access" {
      for_each = ["inside"]
      content {
        egress = "ALL_TRAFFIC"
        network_interfaces {
          subnetwork = vpc_access.value
        }
      }
    }
  }
}

resource "google_cloud_run_v2_service" "by_no_block" {
  name     = "by-no-block"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_ALL"
  template {
    containers {
      image = "example.com/by-no-block:1"
      env {
        name  = "STORE_URL"
        value = google_cloud_run_v2_service.store.uri
      }
    }
    dynamic "vpc_access" {
      for_each = []
      content {
        egress = "ALL_TRAFFIC"
        network_interfaces {
          subnetwork = vpc_access.value
        }
      }
    }
  }
}

resource "google_cloud_run_v2_job" "job_none" {
  name     = "job-none"
  location = "us-central1"
  template {
    template {
      containers {
        image = "example.com/job-none:1"
        env {
          name  = "STORE_URL"
          value = google_cloud_run_v2_service.store.uri
        }
      }
    }
  }
}

resource "google_cloud_run_v2_job" "job_all" {
  name     = "job-all"
  location = "us-central1"
  template {
    template {
      containers {
        image = "example.com/job-all:1"
        env {
          name  = "STORE_URL"
          value = google_cloud_run_v2_service.store.uri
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
}

# Cloud Run's first API says it in annotations.
resource "google_cloud_run_service" "older_none" {
  name     = "older-none"
  location = "us-central1"
  template {
    spec {
      containers {
        image = "example.com/older-none:1"
        env {
          name  = "STORE_URL"
          value = google_cloud_run_v2_service.store.uri
        }
      }
    }
  }
}

resource "google_cloud_run_service" "older_blank" {
  name     = "older-blank"
  location = "us-central1"
  template {
    metadata {
      annotations = {
        "run.googleapis.com/execution-environment" = "gen2"
      }
    }
    spec {
      containers {
        image = "example.com/older-blank:1"
        env {
          name  = "STORE_URL"
          value = google_cloud_run_v2_service.store.uri
        }
      }
    }
  }
}

resource "google_cloud_run_service" "older_private" {
  name     = "older-private"
  location = "us-central1"
  template {
    metadata {
      annotations = {
        "run.googleapis.com/vpc-access-connector" = "projects/example-project/locations/us-central1/connectors/inside"
      }
    }
    spec {
      containers {
        image = "example.com/older-private:1"
        env {
          name  = "STORE_URL"
          value = google_cloud_run_v2_service.store.uri
        }
      }
    }
  }
}

resource "google_cloud_run_service" "older_all" {
  name     = "older-all"
  location = "us-central1"
  template {
    metadata {
      annotations = {
        "run.googleapis.com/vpc-access-connector" = "projects/example-project/locations/us-central1/connectors/inside"
        "run.googleapis.com/vpc-access-egress"    = "all-traffic"
      }
    }
    spec {
      containers {
        image = "example.com/older-all:1"
        env {
          name  = "STORE_URL"
          value = google_cloud_run_v2_service.store.uri
        }
      }
    }
  }
}

resource "google_cloud_run_service" "older_inside" {
  name     = "older-inside"
  location = "us-central1"
  template {
    metadata {
      annotations = {
        "run.googleapis.com/network-interfaces" = jsonencode([{ subnetwork = "inside" }])
        "run.googleapis.com/vpc-access-egress"  = "all-traffic"
      }
    }
    spec {
      containers {
        image = "example.com/older-inside:1"
        env {
          name  = "STORE_URL"
          value = google_cloud_run_v2_service.store.uri
        }
      }
    }
  }
}
