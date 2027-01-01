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

# Programs on Cloud Run, and every way one of their variables is given: read
# from a secret whose name is written out, or taken from somewhere else, and
# set to text, to an empty text, or to nothing (ADR-0074 §4, amendment of
# 2027-01-01). Read by `cloister inspect` from the plan before any of it is made
# and from the state once all of it is. Nothing was asked of Google Cloud: it
# was applied to a program that answers as Google's API does, which names the
# secret "orders-db" by the number of its project.

variable "db_secret" {
  type    = string
  default = "orders-db"
}

variable "db_version" {
  type    = string
  default = "3"
}

variable "hidden_name" {
  type      = string
  default   = "hidden-name"
  sensitive = true
}

variable "empty" {
  type    = string
  default = ""
}

variable "mode" {
  type    = string
  default = "full"
}

variable "secrets" {
  type = map(object({ secret = string, version = string }))
  default = {
    FIRST_KEY  = { secret = "first-key", version = "latest" }
    SECOND_KEY = { secret = "second-key", version = "2" }
  }
}

variable "texts" {
  type = map(string)
  default = {
    LEVEL = "info"
    NONE  = ""
  }
}

locals {
  image = "us-docker.pkg.dev/example-project/shop/app:1"
  names = { rates = "rates-key" }
}

resource "google_secret_manager_secret" "db" {
  secret_id = "orders-db"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "db" {
  secret      = google_secret_manager_secret.db.id
  secret_data = "not-a-secret"
}

resource "google_cloud_run_v2_service" "orders" {
  name     = "orders"
  location = "us-central1"
  template {
    containers {
      image = local.image
      env {
        name = "LITERAL"
        value_source {
          secret_key_ref {
            secret  = "literal-pin"
            version = "3"
          }
        }
      }
      env {
        name = "OWN_PROJECT"
        value_source {
          secret_key_ref {
            secret  = "projects/example-project/secrets/literal-pin"
            version = "latest"
          }
        }
      }
      env {
        name = "OTHER_PROJECT"
        value_source {
          secret_key_ref {
            secret  = "projects/other-project/secrets/literal-pin"
            version = "latest"
          }
        }
      }
      env {
        name = "FROM_VAR"
        value_source {
          secret_key_ref {
            secret  = var.db_secret
            version = var.db_version
          }
        }
      }
      env {
        name = "FROM_LOCAL"
        value_source {
          secret_key_ref {
            secret  = local.names["rates"]
            version = "latest"
          }
        }
      }
      env {
        name = "FROM_SECRET_ID"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.db.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "FROM_ID"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.db.id
            version = "latest"
          }
        }
      }
      env {
        name = "FROM_NAME"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.db.name
            version = "latest"
          }
        }
      }
      env {
        name = "MADE_VERSION"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.db.secret_id
            version = google_secret_manager_secret_version.db.version
          }
        }
      }
      env {
        name = "NO_VERSION"
        value_source {
          secret_key_ref {
            secret = "literal-pin"
          }
        }
      }
      env {
        name  = "MODE"
        value = var.mode
      }
      env {
        name  = "EMPTY"
        value = ""
      }
      env {
        name  = "EMPTY_VAR"
        value = var.empty
      }
      env {
        name  = "NULL"
        value = null
      }
      env {
        name = "ALONE"
      }
    }
  }
}

# One sensitive name marks every variable of its container.
resource "google_cloud_run_v2_service" "hidden" {
  name     = "hidden"
  location = "us-central1"
  template {
    containers {
      image = local.image
      env {
        name = "HIDDEN_NAME"
        value_source {
          secret_key_ref {
            secret  = var.hidden_name
            version = "latest"
          }
        }
      }
      env {
        name  = "LEVEL"
        value = "info"
      }
    }
  }
}

# Variables that the configuration writes in no row of their own.
resource "google_cloud_run_v2_service" "each" {
  name     = "each"
  location = "us-central1"
  template {
    containers {
      image = local.image
      dynamic "env" {
        for_each = var.secrets
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value.secret
              version = env.value.version
            }
          }
        }
      }
      dynamic "env" {
        for_each = var.texts
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }
}

# A variable that is a secret where one is named, and text elsewhere.
resource "google_cloud_run_v2_service" "either" {
  name     = "either"
  location = "us-central1"
  template {
    containers {
      image = local.image
      env {
        name  = "PERHAPS"
        value = var.db_secret == "" ? "text" : null
        dynamic "value_source" {
          for_each = var.db_secret == "" ? [] : [var.db_secret]
          content {
            secret_key_ref {
              secret  = value_source.value
              version = "latest"
            }
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_job" "nightly" {
  name     = "nightly"
  location = "us-central1"
  template {
    template {
      containers {
        image = local.image
        env {
          name = "FROM_VAR"
          value_source {
            secret_key_ref {
              secret  = var.db_secret
              version = var.db_version
            }
          }
        }
        env {
          name  = "EMPTY"
          value = ""
        }
      }
    }
  }
}

# A service of the API's first version, which gives a secret of another project
# a name of its own.
resource "google_cloud_run_service" "first" {
  name     = "first"
  location = "us-central1"
  template {
    metadata {
      annotations = {
        "run.googleapis.com/secrets" = "shared-pin:projects/other-project/secrets/literal-pin"
      }
    }
    spec {
      containers {
        image = local.image
        env {
          name = "LITERAL"
          value_from {
            secret_key_ref {
              name = "literal-pin"
              key  = "latest"
            }
          }
        }
        env {
          name = "ALIASED"
          value_from {
            secret_key_ref {
              name = "shared-pin"
              key  = "latest"
            }
          }
        }
        env {
          name = "FROM_VAR"
          value_from {
            secret_key_ref {
              name = var.db_secret
              key  = var.db_version
            }
          }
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

# One that gives no secret a name of its own. Its annotations are the
# provider's to set, so the plan knows them only after apply.
resource "google_cloud_run_service" "plain" {
  name     = "plain"
  location = "us-central1"
  template {
    spec {
      containers {
        image = local.image
        env {
          name = "LITERAL"
          value_from {
            secret_key_ref {
              name = "literal-pin"
              key  = "latest"
            }
          }
        }
      }
    }
  }
}

# The configuration of a module is not read.
module "app" {
  source = "./app"
  image  = local.image
  secret = var.db_secret
}
