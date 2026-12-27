#!/usr/bin/env bash
# A measurement, never merged: what a container kubelet starts again finds of what the last one wrote.
set -u
IMAGE=mcr.microsoft.com/cbl-mariner/base/python@sha256:d1dd9c1296ec1a311efc2dd35d74a9c8f2be3c5e264d9a26c847b1123807312c
kind create cluster --name zz --wait 120s 2>&1 | tail -3
kubectl version 2>&1 | tail -2
kubectl apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata: {name: again}
spec:
  restartPolicy: Always
  containers:
    - name: tool
      image: ${IMAGE}
      command: ["python3", "-c"]
      args:
        - |
          import os, time
          print("pid", os.getpid(), "finds /tmp/mine:", os.path.exists("/tmp/mine"), "/root/mine:", os.path.exists("/root/mine"), "/volume/mine:", os.path.exists("/volume/mine"), flush=True)
          for path in ("/tmp/mine", "/root/mine", "/volume/mine"):
              open(path, "w").write("x")
          time.sleep(5)
          raise SystemExit(3)
      volumeMounts: [{name: volume, mountPath: /volume}]
  volumes: [{name: volume, emptyDir: {}}]
YAML
for _ in $(seq 60); do
  [ "$(kubectl get pod again -o jsonpath='{.status.containerStatuses[0].restartCount}')" -ge 1 ] 2>/dev/null && break
  sleep 2
done
sleep 2
echo "zz: before: $(kubectl logs again --previous)"
echo "zz: after:  $(kubectl logs again)"
kubectl get pod again -o json | python3 -c 'import json, sys; s = json.load(sys.stdin)["status"]["containerStatuses"][0]; print("zz: status:", json.dumps({k: s[k] for k in ("restartCount", "containerID", "lastState", "state")}))'
