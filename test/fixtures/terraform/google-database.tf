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

# Programs on Cloud Run and the databases that Cloud SQL runs for them, in each
# way a program is given one (ADR-0069 §1, amendment of 2027-01-01). Two plans
# of it are read by `cloister inspect`: the first one, and one after the
# databases "orders" and "ledger" were made. Neither asks Google Cloud
# anything: `tofu plan -refresh=false`, the second with a state that has the
# two, whose addresses are made up.

resource "google_sql_database_instance" "orders" {
  name             = "orders"
  database_version = "POSTGRES_17"
  settings {
    tier = "db-f1-micro"
    ip_configuration {
      ipv4_enabled    = false
      private_network = "projects/example-project/global/networks/default"
    }
  }
}

# It states its region, so the first plan gives the whole of its name.
resource "google_sql_database_instance" "ledger" {
  name             = "ledger"
  region           = "us-central1"
  database_version = "MYSQL_8_0"
  settings {
    tier = "db-f1-micro"
    ip_configuration {
      ipv4_enabled    = false
      private_network = "projects/example-project/global/networks/default"
    }
  }
}

# An instance's name ends in what is made with it, so a plan does not give it.
resource "terraform_data" "suffix" {
  input = "x"
}

resource "google_sql_database_instance" "scratch" {
  name             = "scratch-${terraform_data.suffix.id}"
  database_version = "POSTGRES_17"
  settings {
    tier = "db-f1-micro"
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
      env {
        name  = "DB_HOST"
        value = google_sql_database_instance.orders.private_ip_address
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

# At the socket that Cloud Run puts in its container.
resource "google_cloud_run_v2_service" "admin" {
  name     = "admin"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    containers {
      image = "example.com/admin:1"
      args  = ["--listen=8080"]
      env {
        name  = "DB_HOST"
        value = "/cloudsql/${google_sql_database_instance.orders.connection_name}"
      }
      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }
    }
    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [google_sql_database_instance.orders.connection_name]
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
        value = "app@tcp(${google_sql_database_instance.ledger.private_ip_address}:3306)/books"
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
resource "google_cloud_run_v2_service" "trial" {
  name     = "trial"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    containers {
      image = "example.com/trial:1"
      env {
        name  = "INSTANCE_CONNECTION_NAME"
        value = google_sql_database_instance.scratch.connection_name
      }
    }
  }
}

# One that another configuration makes, by the text of its name.
resource "google_cloud_run_v2_job" "report" {
  name     = "report"
  location = "us-central1"
  template {
    template {
      containers {
        image = "example.com/report:1"
        args  = ["--from=host=/cloudsql/example-project:us-central1:archive user=report"]
        volume_mounts {
          name       = "cloudsql"
          mount_path = "/cloudsql"
        }
      }
      volumes {
        name = "cloudsql"
        cloud_sql_instance {
          instances = ["example-project:us-central1:archive"]
        }
      }
    }
  }
}

# Two, in the annotation that Cloud Run's first API reads.
resource "google_cloud_run_service" "older" {
  name     = "older"
  location = "us-central1"
  template {
    metadata {
      annotations = {
        "run.googleapis.com/cloudsql-instances" = "example-project:us-central1:archive,${google_sql_database_instance.orders.connection_name}"
      }
    }
    spec {
      containers {
        image = "example.com/older:1"
      }
    }
  }
}
