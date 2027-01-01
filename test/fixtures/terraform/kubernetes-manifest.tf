terraform {
  required_providers {
    kubernetes = { source = "hashicorp/kubernetes", version = "2.38.0" }
  }
}

provider "kubernetes" {
  config_path = "~/.kube/config"
}

# Kubernetes objects that Terraform holds whole, with values in another type
# than Kubernetes takes: numbers and booleans where it takes text, and text
# where it takes a number. Read by `cloister inspect` from the rendered plan
# and from the state after it. To render a `kubernetes_manifest` the provider
# asks a cluster, which has the namespace "shop" and Knative Serving's CRDs.

variable "pin" {
  type      = number
  sensitive = true
  default   = 190045
}

resource "terraform_data" "later" {
  input = "after-apply"
}

resource "kubernetes_manifest" "server" {
  manifest = {
    apiVersion = "apps/v1"
    kind       = "Deployment"
    metadata   = { name = "server", namespace = "shop" }
    spec = {
      replicas = "1"
      selector = { matchLabels = { app = "server", version = 2 } }
      template = {
        metadata = { labels = { app = "server", version = 2 } }
        spec = {
          containers = [{
            name    = "server"
            image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
            command = ["/agnhost"]
            args    = ["pause", 8080, 1234567890123, 1.5, true]
            env = [
              { name = "PORT", value = 8080 },
              { name = "VERBOSE", value = false },
              { name = "PIN", value = var.pin },
              { name = "LATER", value = terraform_data.later.output },
            ]
            ports     = [{ name = "http", containerPort = "8080" }]
            resources = { limits = { cpu = 1, memory = "512Mi" } }
          }]
        }
      }
    }
  }
}

resource "kubernetes_manifest" "server_service" {
  manifest = {
    apiVersion = "v1"
    kind       = "Service"
    metadata   = { name = "server", namespace = "shop" }
    spec = {
      selector = { app = "server", version = 2 }
      ports    = [{ name = "http", port = "80", targetPort = "http" }]
    }
  }
}

resource "kubernetes_manifest" "probe" {
  manifest = {
    apiVersion = "batch/v1"
    kind       = "Job"
    metadata   = { name = "probe", namespace = "shop" }
    spec = {
      template = {
        spec = {
          restartPolicy = "Never"
          containers = [{
            name    = "probe"
            image   = "registry.k8s.io/e2e-test-images/agnhost:2.53"
            command = ["/agnhost"]
            args    = ["pause", 2, "--next=http://server.shop.svc.cluster.local:80"]
          }]
        }
      }
    }
  }
}

resource "kubernetes_manifest" "site" {
  manifest = {
    apiVersion = "serving.knative.dev/v1"
    kind       = "Service"
    metadata   = { name = "site", namespace = "shop" }
    spec = {
      template = {
        spec = {
          containers = [{
            image     = "registry.k8s.io/e2e-test-images/agnhost:2.53"
            args      = ["pause", 3000]
            env       = [{ name = "WORKERS", value = 4 }]
            ports     = [{ containerPort = "3000" }]
            resources = { limits = { cpu = 1 } }
          }]
        }
      }
    }
  }
}
