# relay.capnp — presents a port a program serves on loopback alone (ADR-0091).
#
# A container is reached over its networks at its own address, never at its
# loopback. For a port a bundle declares `loopbackOnly`, compose runs one more
# container of the gateway's image, in the bundle's network namespace, with
# this config: whatever reaches `port` is handed to `program`, and what the
# program answers is handed back as it arrives.
#
# Both addresses are the placement's to give, on workerd's command line
# (`relayService`, cli/lib/cluster/compose-relay.mjs), so neither is here:
# without them workerd does not start.

using Workerd = import "/workerd/workerd.capnp";

const relay :Workerd.Config = (
  sockets = [(name = "port", http = (), service = "program")],
  services = [
    (
      name = "program",
      # The program is dialled at its loopback, and a request names it as one
      # made there does, whatever name the caller reached the port by.
      external = (http = (injectRequestHeaders = [(name = "Host", value = "localhost")])),
    ),
  ],
);
