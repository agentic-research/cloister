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

variable "project_number" {
  type = string
}
