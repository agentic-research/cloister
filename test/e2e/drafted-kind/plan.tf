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

# A system that lives in GCP and is also started on a kind cluster. Every
# image is the public Kubernetes test image. Each workload runs as its own
# service account, and the server grants the role that invokes it to caller,
# batch and probe: that is how Cloud Run enforces the graph. The server takes
# only what comes by its project's network, so each of the three sends by it.
# `dev/lowered-kind.sh drafted` drafts a cluster.toml from the rendered plan,
# checks the plan against it, lowers it, applies it to a kind cluster, and
# checks that the cluster enforces the same graph.
#
# The service accounts are named here, not made, as they are when another
# module makes them. One made in this module has the same email in the
# rendered plan: the provider knows it before apply.
#
# Here a workload is called what GCP calls it, and on the kind cluster what
# its bundle is called: server-prod here is server there, and so are caller,
# probe and batch. stranger has one name in both. Nothing derives one name
# from the other. The draft is told each one that differs
# (`--bundle server-prod=server`) and writes the name used here as `name` on
# the bundle's prod placement row, which the check joins by. What each
# workload runs is the same in both places: one declaration, checked here and
# lowered for kind.

resource "google_cloud_run_v2_service" "server" {
  name     = "server-prod"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    service_account = "server@example-project.iam.gserviceaccount.com"
    containers {
      image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
      command = ["/agnhost"]
      args    = ["netexec", "--http-port=8080"]
      ports {
        name           = "http1"
        container_port = 8080
      }
      # The server's CPU and memory, which the draft copies to its bundle and
      # kind applies: one CPU and 512 MiB in GCP and on kind (ADR-0088).
      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }
    }
  }
}

resource "google_cloud_run_v2_service" "caller" {
  name     = "caller-prod"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    service_account = "caller@example-project.iam.gserviceaccount.com"
    containers {
      image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
      command = ["/agnhost"]
      args    = ["pause"]
      env {
        name  = "SERVER_URL"
        value = google_cloud_run_v2_service.server.uri
      }
      env {
        name  = "LOG_LEVEL"
        value = "info"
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

resource "google_cloud_run_v2_service" "stranger" {
  name     = "stranger"
  location = "us-central1"
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  template {
    service_account = "stranger@example-project.iam.gserviceaccount.com"
    containers {
      image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
      command = ["/agnhost"]
      args    = ["pause"]
    }
  }
}

resource "google_cloud_run_v2_job" "probe" {
  name     = "probe-prod"
  location = "us-central1"
  template {
    template {
      service_account = "probe@example-project.iam.gserviceaccount.com"
      containers {
        image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
        command = ["sh"]
        args    = ["-c", "curl -fsS --max-time 20 \"$SERVER_URL/hostname\""]
        env {
          name  = "SERVER_URL"
          value = google_cloud_run_v2_service.server.uri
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

# A job that runs two containers. Nothing in a Cloud Run job says which one is
# the job, so it is drafted only from the one the operator names:
# `--container batch=main` (ADR-0074, amendment of 2026-12-03). The sidecar
# comes first and never exits. A bundle drafted from it would not be given the
# server's address, and its Job would never complete.
resource "google_cloud_run_v2_job" "batch" {
  name     = "batch-prod"
  location = "us-central1"
  template {
    template {
      service_account = "batch@example-project.iam.gserviceaccount.com"
      containers {
        name    = "sidecar"
        image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
        command = ["/agnhost"]
        args    = ["pause"]
      }
      containers {
        name    = "main"
        image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
        command = ["sh"]
        args    = ["-c", "curl -fsS --max-time 20 \"$SERVER_URL/hostname\""]
        env {
          name  = "SERVER_URL"
          value = google_cloud_run_v2_service.server.uri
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

# Who may invoke the server: caller, batch and probe, each by its own service
# account, and not stranger. Nothing here grants the role to everyone
# (allUsers) or turns Cloud Run's invoker check off (invoker_iam_disabled),
# and the check reads either as a contradiction. On kind, the NetworkPolicy
# cluster.toml lowers to admits the same three.

resource "google_cloud_run_v2_service_iam_member" "caller_calls_server" {
  name     = google_cloud_run_v2_service.server.name
  location = "us-central1"
  role     = "roles/run.invoker"
  member   = "serviceAccount:caller@example-project.iam.gserviceaccount.com"
}

resource "google_cloud_run_v2_service_iam_member" "batch_calls_server" {
  name     = google_cloud_run_v2_service.server.name
  location = "us-central1"
  role     = "roles/run.invoker"
  member   = "serviceAccount:batch@example-project.iam.gserviceaccount.com"
}

resource "google_cloud_run_v2_service_iam_member" "probe_calls_server" {
  name     = google_cloud_run_v2_service.server.name
  location = "us-central1"
  role     = "roles/run.invoker"
  member   = "serviceAccount:probe@example-project.iam.gserviceaccount.com"
}
