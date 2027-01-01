terraform {
  required_providers {
    kubernetes = { source = "hashicorp/kubernetes", version = "2.38.0" }
  }
}

provider "kubernetes" {
  config_path = "~/.kube/config"
}

# Programs on Kubernetes, and every way one of their variables is given: read
# from a secret whose name is written out, or taken from somewhere else, from
# another object or from the pod itself, and set to text, to an empty text, or
# to nothing (ADR-0074 §4, amendment of 2027-01-01). Read by `cloister inspect`
# from the rendered plan and from the state after it, which were made on a kind
# cluster that has the namespace "shop".

variable "db_secret" {
  type    = string
  default = "orders-db"
}

variable "secrets" {
  type = map(object({ secret = string, key = string }))
  default = {
    FIRST_KEY = { secret = "orders-db", key = "first" }
  }
}

resource "kubernetes_secret_v1" "db" {
  metadata {
    name      = "orders-db"
    namespace = "shop"
  }
  data = {
    password = "not-a-secret"
    first    = "not-a-secret"
  }
}

resource "kubernetes_config_map_v1" "settings" {
  metadata {
    name      = "settings"
    namespace = "shop"
  }
  data = {
    level = "info"
  }
}

resource "kubernetes_deployment_v1" "orders" {
  wait_for_rollout = false
  metadata {
    name      = "orders"
    namespace = "shop"
  }
  spec {
    replicas = 1
    selector {
      match_labels = { app = "orders" }
    }
    template {
      metadata {
        labels = { app = "orders" }
      }
      spec {
        container {
          name  = "orders"
          image = "registry.k8s.io/e2e-test-images/agnhost:2.53"
          args  = ["pause"]
          env {
            name = "LITERAL"
            value_from {
              secret_key_ref {
                name = "orders-db"
                key  = "password"
              }
            }
          }
          env {
            name = "FROM_VAR"
            value_from {
              secret_key_ref {
                name = var.db_secret
                key  = "password"
              }
            }
          }
          env {
            name = "FROM_RESOURCE"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.db.metadata[0].name
                key  = "password"
              }
            }
          }
          env {
            name = "FROM_CONFIG"
            value_from {
              config_map_key_ref {
                name = kubernetes_config_map_v1.settings.metadata[0].name
                key  = "level"
              }
            }
          }
          env {
            name = "POD_NAME"
            value_from {
              field_ref {
                field_path = "metadata.name"
              }
            }
          }
          env {
            name = "CPU_LIMIT"
            value_from {
              resource_field_ref {
                container_name = "orders"
                resource       = "limits.cpu"
              }
            }
          }
          env {
            name  = "LEVEL"
            value = "info"
          }
          env {
            name  = "EMPTY"
            value = ""
          }
          env {
            name = "ALONE"
          }
        }
      }
    }
  }
}

# Variables that the configuration writes in no row of their own.
resource "kubernetes_deployment_v1" "each" {
  wait_for_rollout = false
  metadata {
    name      = "each"
    namespace = "shop"
  }
  spec {
    replicas = 1
    selector {
      match_labels = { app = "each" }
    }
    template {
      metadata {
        labels = { app = "each" }
      }
      spec {
        container {
          name  = "each"
          image = "registry.k8s.io/e2e-test-images/agnhost:2.53"
          args  = ["pause"]
          dynamic "env" {
            for_each = var.secrets
            content {
              name = env.key
              value_from {
                secret_key_ref {
                  name = env.value.secret
                  key  = env.value.key
                }
              }
            }
          }
        }
      }
    }
  }
}

# The same of an object that Terraform holds whole: one that takes a value from
# elsewhere, and one whose every value is written out.
resource "kubernetes_manifest" "held" {
  manifest = {
    apiVersion = "apps/v1"
    kind       = "Deployment"
    metadata   = { name = "held", namespace = "shop" }
    spec = {
      selector = { matchLabels = { app = "held" } }
      template = {
        metadata = { labels = { app = "held" } }
        spec = {
          containers = [{
            name  = "held"
            image = "registry.k8s.io/e2e-test-images/agnhost:2.53"
            args  = ["pause"]
            env = [
              { name = "LITERAL", valueFrom = { secretKeyRef = { name = "orders-db", key = "password" } } },
              { name = "FROM_VAR", valueFrom = { secretKeyRef = { name = var.db_secret, key = "password" } } },
              { name = "FROM_CONFIG", valueFrom = { configMapKeyRef = { name = "settings", key = "level" } } },
              { name = "LEVEL", value = "info" },
              { name = "ALONE" },
            ]
          }]
        }
      }
    }
  }
}

resource "kubernetes_manifest" "written" {
  manifest = {
    apiVersion = "apps/v1"
    kind       = "Deployment"
    metadata   = { name = "written", namespace = "shop" }
    spec = {
      selector = { matchLabels = { app = "written" } }
      template = {
        metadata = { labels = { app = "written" } }
        spec = {
          containers = [{
            name  = "written"
            image = "registry.k8s.io/e2e-test-images/agnhost:2.53"
            args  = ["pause"]
            env = [
              { name = "LITERAL", valueFrom = { secretKeyRef = { name = "orders-db", key = "password" } } },
              { name = "LEVEL", value = "info" },
            ]
          }]
        }
      }
    }
  }
}
