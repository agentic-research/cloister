# Nothing of its own: it calls another module.
variable "image" {
  type = string
}

module "inner" {
  source   = "../app/store"
  name     = "wrapped"
  image    = var.image
  location = "us-central1"
}

output "url" {
  value = module.inner.url
}
