# A service that is added once the others are there, in a configuration that
# reads no project.
resource "google_cloud_run_v2_service" "late" {
  name     = "late"
  location = var.region
  template {
    containers {
      image = local.image
      env {
        name  = "PEER"
        value = "https://server-${var.project_number}.${var.region}.run.app"
      }
    }
  }
}
