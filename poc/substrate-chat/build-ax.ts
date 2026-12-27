// Build a PoC-only AX client. Preserve upstream task checks, certificate
// issuance and streaming. Only replace the guest connection selection.
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

// Let the selected Go binary locate its matching toolchain.
delete process.env.GOROOT;
const version = "v0.4.0-rc.3";
const module = await $`go mod download -json github.com/google/ax@${version}`.json();
if (module.Sum !== "h1:UeZXMvCNSlyGvhlMocxUbCN0ShJ1n2UmsZqLb+P7hp8=")
	throw new Error("Unexpected AX module checksum");

const dir = mkdtempSync(join(tmpdir(), "ax-guest-"));
try {
	cpSync(module.Dir, dir, { recursive: true });
	await $`chmod -R u+w ${dir}`;
	const path = join(dir, "cmd/ax/main.go");
	const src = await Bun.file(path).text();
	const start = src.indexOf("func dialGuest(");
	const end = src.indexOf("// interruptExitWindow ", start);
	if (start < 0 || end < 0) throw new Error("Unknown AX guest implementation");
	const direct = `func dialGuest(targetActor, kubeContext, axNamespace string) (*guest.Client, func(), error) {
	addr := os.Getenv("ATENET_ROUTER_ADDR")
	if addr == "" {
		return nil, nil, fmt.Errorf("missing ATENET_ROUTER_ADDR")
	}
	if axNamespace == "" {
		axNamespace = v1alpha1.DefaultSystemNamespace
	}
	cfg, err := tunnel.RouterTLSConfig(context.Background(), ensureKubectl, kubeContext, axNamespace, "ax-server")
	if err != nil {
		return nil, nil, err
	}
	client, err := guest.DialTLS(addr, targetActor, cfg)
	return client, func() {}, err
}

`;
	await Bun.write(path, src.slice(0, start) + direct + src.slice(end));
	const tls = join(dir, "internal/tunnel/router_tls.go");
	const source = await Bun.file(tls).text();
	// In a pod, use only kubelet projections. Read the current identity at
	// each handshake so a reconnect sees certificate rotation.
	const entry = "func RouterTLSConfig(";
	const body = source.indexOf("{", source.indexOf(entry));
	if (!source.includes(entry) || body < 0)
		throw new Error("Unknown AX router TLS implementation");
	const mounted = `
	if os.Getenv("AX_POD_MTLS") == "1" {
		const bundle = "/run/podidentity.podcert.ate.dev/credential-bundle.pem"
		ca, err := os.ReadFile("/run/servicedns-ca/trust-bundle.pem")
		if err != nil {
			return nil, fmt.Errorf("reading projected router CA: %w", err)
		}
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(ca) {
			return nil, fmt.Errorf("no certificates in projected router CA")
		}
		return &tls.Config{
			MinVersion: tls.VersionTLS12,
			RootCAs: roots,
			ServerName: routerServerName,
			GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
				pem, err := os.ReadFile(bundle)
				if err != nil {
					return nil, fmt.Errorf("reading projected pod identity: %w", err)
				}
				cert, err := tls.X509KeyPair(pem, pem)
				return &cert, err
			},
		}, nil
	}
`;
	// Keep kubectl discovery warnings out of the local trust bundle JSON.
	await Bun.write(tls, source
		.slice(0, body + 1).concat(mounted, source.slice(body + 1))
		.replaceAll(").CombinedOutput()", ").Output()")
		.replace("context.WithTimeout(ctx, 30*time.Second)", "context.WithTimeout(ctx, 2*time.Minute)"));
	const output = join(import.meta.dir, "ax-direct");
	const { TARGETOS, TARGETARCH } = process.env;
	const env = { ...process.env };
	if (TARGETOS) env.GOOS = TARGETOS;
	if (TARGETARCH) env.GOARCH = TARGETARCH;
	await $`CGO_ENABLED=0 go build -mod=readonly -trimpath -o ${output} ./cmd/ax`.env(env).cwd(dir);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
