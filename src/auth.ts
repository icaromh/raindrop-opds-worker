const encoder = new TextEncoder();

/**
 * Constant-time string comparison by hashing both inputs to fixed-length SHA-256 digests
 * so neither string length nor character prefixes leak via timing side-channels.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
	const [hashA, hashB] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(a)),
		crypto.subtle.digest("SHA-256", encoder.encode(b)),
	]);
	return crypto.subtle.timingSafeEqual(hashA, hashB);
}

function unauthorizedResponse(): Response {
	return new Response("Unauthorized", {
		status: 401,
		headers: {
			"WWW-Authenticate": 'Basic realm="Raindrop OPDS", charset="UTF-8"',
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

function decodeBase64Utf8(b64: string): string | null {
	try {
		const binary = atob(b64.trim());
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return new TextDecoder("utf-8").decode(bytes);
	} catch {
		return null;
	}
}

export async function verifyBasicAuth(
	request: Request,
	expectedUser: string,
	expectedPass: string,
): Promise<Response | null> {
	if (!expectedUser || !expectedPass) {
		return new Response("Server authentication is not configured", { status: 500 });
	}

	const header = request.headers.get("Authorization");
	if (!header) {
		return unauthorizedResponse();
	}

	const match = header.match(/^Basic\s+(.+)$/i);
	if (!match) {
		return unauthorizedResponse();
	}

	const decoded = decodeBase64Utf8(match[1]);
	if (decoded === null) {
		return unauthorizedResponse();
	}

	const colonIdx = decoded.indexOf(":");
	if (colonIdx === -1) {
		return unauthorizedResponse();
	}

	const providedUser = decoded.slice(0, colonIdx);
	const providedPass = decoded.slice(colonIdx + 1);

	const [userOk, passOk] = await Promise.all([
		timingSafeEqualStrings(providedUser, expectedUser),
		timingSafeEqualStrings(providedPass, expectedPass),
	]);

	if (!userOk || !passOk) {
		return unauthorizedResponse();
	}

	return null;
}
