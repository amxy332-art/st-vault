package com.stvault.app;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Lightweight localhost-only HTTP Server (127.0.0.1:9527) for receiving
 * large SillyTavern chat archive payloads directly without touching clipboard.
 */
public class LocalVaultServer {

    public interface PayloadCallback {
        void onArchiveJsonReceived(String jsonBody);
    }

    private final int port;
    private final PayloadCallback callback;
    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private Thread acceptThread;

    public LocalVaultServer(int port, PayloadCallback callback) {
        this.port = port;
        this.callback = callback;
    }

    public synchronized boolean start() {
        if (running) return true;
        try {
            serverSocket = new ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"));
            running = true;
            acceptThread = new Thread(this::acceptLoop, "STVault-LocalReceiver");
            acceptThread.setDaemon(true);
            acceptThread.start();
            return true;
        } catch (IOException e) {
            running = false;
            return false;
        }
    }

    public synchronized void stop() {
        running = false;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {
            }
            serverSocket = null;
        }
    }

    public boolean isRunning() {
        return running && serverSocket != null && !serverSocket.isClosed();
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket client = serverSocket.accept();
                handleClient(client);
            } catch (IOException e) {
                if (!running) break;
            }
        }
    }

    private void handleClient(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(15000);
            InputStream in = s.getInputStream();
            BufferedOutputStream out = new BufferedOutputStream(s.getOutputStream());

            // Read HTTP headers up to \r\n\r\n
            ByteArrayOutputStream headerBuf = new ByteArrayOutputStream();
            int state = 0;
            int b;
            while ((b = in.read()) != -1) {
                headerBuf.write(b);
                if (state == 0 && b == '\r') state = 1;
                else if (state == 1 && b == '\n') state = 2;
                else if (state == 2 && b == '\r') state = 3;
                else if (state == 3 && b == '\n') break;
                else state = 0;
                if (headerBuf.size() > 32768) break;
            }

            String rawHeaders = new String(headerBuf.toByteArray(), StandardCharsets.UTF_8);
            String[] lines = rawHeaders.split("\r\n");
            if (lines.length == 0) return;

            String requestLine = lines[0];
            String[] reqParts = requestLine.split(" ");
            String method = reqParts.length > 0 ? reqParts[0].toUpperCase(Locale.ROOT) : "GET";
            String path = reqParts.length > 1 ? reqParts[1] : "/";

            if ("OPTIONS".equals(method)) {
                writeHttpResponse(out, 204, "");
                return;
            }

            int contentLength = 0;
            for (int i = 1; i < lines.length; i++) {
                String lower = lines[i].toLowerCase(Locale.ROOT);
                if (lower.startsWith("content-length:")) {
                    try {
                        contentLength = Integer.parseInt(lines[i].substring(15).trim());
                    } catch (NumberFormatException ignored) {
                    }
                }
            }

            if ("GET".equals(method) && path.startsWith("/api/ping")) {
                writeHttpResponse(out, 200, "{\"ok\":true,\"app\":\"ST Vault\"}");
                return;
            }

            if ("POST".equals(method) && path.startsWith("/api/import")) {
                byte[] bodyBytes = readExactBytes(in, contentLength);
                String jsonBody = new String(bodyBytes, StandardCharsets.UTF_8);
                if (callback != null && !jsonBody.trim().isEmpty()) {
                    callback.onArchiveJsonReceived(jsonBody);
                }
                writeHttpResponse(out, 200, "{\"ok\":true}");
                return;
            }

            writeHttpResponse(out, 404, "{\"error\":\"not_found\"}");
        } catch (IOException ignored) {
        }
    }

    private byte[] readExactBytes(InputStream in, int len) throws IOException {
        if (len <= 0) return new byte[0];
        byte[] data = new byte[len];
        int offset = 0;
        while (offset < len) {
            int read = in.read(data, offset, len - offset);
            if (read == -1) break;
            offset += read;
        }
        if (offset == len) return data;
        byte[] trimmed = new byte[offset];
        System.arraycopy(data, 0, trimmed, 0, offset);
        return trimmed;
    }

    private void writeHttpResponse(BufferedOutputStream out, int status, String json) throws IOException {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        String statusText = status == 204 ? "No Content" : (status == 200 ? "OK" : "Not Found");
        String headers = "HTTP/1.1 " + status + " " + statusText + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                + "Access-Control-Allow-Headers: Content-Type\r\n"
                + "Access-Control-Allow-Private-Network: true\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.UTF_8));
        if (body.length > 0) {
            out.write(body);
        }
        out.flush();
    }
}
