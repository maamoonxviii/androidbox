package com.crtwarp;

import android.graphics.Rect;
import android.graphics.SurfaceTexture;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.view.Surface;
import android.view.SurfaceControl;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * CRT warp: shows the whole Android screen on the TV bent into a user-defined shape (four free corners
 * plus a bow on each edge), to line the picture up with a crooked, curved CRT.
 *
 * How: apps keep composing into layer stack 0. A virtual display mirrors layer stack 0 into a
 * SurfaceTexture; the physical display is switched to a private layer stack that holds only our layer,
 * where the captured picture is drawn through a warped mesh with OpenGL ES. Input, the remote and screen
 * capture tools keep working because, for the rest of the system, apps are still on display 0.
 *
 * Run as root:  CLASSPATH=/data/local/tmp/crtwarp.jar app_process / com.crtwarp.Main run|restore
 */
public final class Main {
    static final String DIR = "/data/local/tmp/crtwarp";
    static final File CONFIG = new File(DIR, "config.json");
    static final File STATUS = new File(DIR, "status.json");
    static final File OFF = new File("/sdcard/crtwarp-off");
    static final int OUR_STACK = 0x43525457; // "CRTW": a layer stack nothing else uses
    static final int GRID_X = 64, GRID_Y = 36; // fine enough for smooth rounded corners

    public static void main(String[] args) throws Exception {
        String cmd = args.length > 0 ? args[0] : "run";
        if (cmd.equals("restore")) { restore(); System.out.println("restored"); return; }
        long seconds = args.length > 1 ? Long.parseLong(args[1]) : 0; // 0 = until stopped
        new Main().run(seconds);
    }

    // ---------- hidden SurfaceControl APIs (Android 10), by reflection ----------
    static Class<?> SC() { return SurfaceControl.class; }
    static Object call(Class<?> c, Object target, String name, Class<?>[] types, Object... args) throws Exception {
        Method m = c.getMethod(name, types);
        return m.invoke(target, args);
    }
    static IBinder physicalToken() throws Exception {
        try { return (IBinder) call(SC(), null, "getInternalDisplayToken", new Class<?>[0]); }
        catch (NoSuchMethodException e) { return (IBinder) call(SC(), null, "getBuiltInDisplay", new Class<?>[]{int.class}, 0); }
    }
    static void open() throws Exception { call(SC(), null, "openTransaction", new Class<?>[0]); }
    static void close() throws Exception { call(SC(), null, "closeTransaction", new Class<?>[0]); }
    static void setStack(IBinder display, int stack) throws Exception {
        open();
        try { call(SC(), null, "setDisplayLayerStack", new Class<?>[]{IBinder.class, int.class}, display, stack); }
        finally { close(); }
    }
    /** Puts the TV back on the normal picture. Safe to run any time. */
    static void restore() throws Exception { setStack(physicalToken(), 0); }

    // ---------- state ----------
    final Object lock = new Object();
    volatile float[] corners = {0, 0, 1, 0, 1, 1, 0, 1}; // TL, TR, BR, BL in output fractions
    volatile float[] bow = {0, 0, 0, 0};                  // top, right, bottom, left (fraction, + = outward)
    volatile float round = 0;                             // corner radius, fraction of the picture height
    volatile boolean meshDirty = true;
    String configText = null;
    int outW, outH, capW, capH, logicalW, logicalH, drawW, drawH, reclaimMs = 3000, swapInterval = 1;

    IBinder phys, virt;
    SurfaceControl layer;
    Surface outSurface, capSurface;
    SurfaceTexture capTex;
    EGLDisplay egl; EGLContext ctx; EGLSurface eglSurface;
    int program, texId, aPos, aTex, uTexMatrix;
    FloatBuffer mesh; int meshVerts;
    final float[] texMatrix = new float[16];
    volatile boolean newFrame = false, running = true;
    long frames = 0, statFrames = 0, statT0 = System.nanoTime();
    float fps = 0;

    void run(long seconds) throws Exception {
        new File(DIR).mkdirs();
        if (OFF.exists()) { System.out.println("crtwarp-off present, not starting"); return; }
        Looper.prepareMainLooper();

        // Sizes: the TV output (physical mode) and the interface size apps draw at.
        String[] wm = shell("wm size").split("\n");
        int[] phy = {1920, 1080}, log = null;
        for (String l : wm) {
            if (l.startsWith("Physical size:")) phy = parseSize(l);
            if (l.startsWith("Override size:")) log = parseSize(l);
        }
        outW = phy[0]; outH = phy[1];
        drawW = 1280; drawH = 720; // size we render at; the display scales it to the TV output
        if (log == null) log = phy;
        logicalW = log[0]; logicalH = log[1];
        readConfig(true);

        phys = physicalToken();
        Runtime.getRuntime().addShutdownHook(new Thread(this::cleanup));

        HandlerThread gl = new HandlerThread("crtwarp-gl");
        gl.start();
        Handler h = new Handler(gl.getLooper());
        final Exception[] err = {null};
        synchronized (lock) {
            h.post(() -> {
                try { setupGl(); } catch (Exception e) { err[0] = e; }
                synchronized (lock) { lock.notifyAll(); }
            });
            lock.wait(10000);
        }
        if (err[0] != null) throw err[0];
        capTex.setOnFrameAvailableListener(t -> { newFrame = true; h.post(this::drawFrame); }, h);

        // Switch the TV to our layer only after the first warped frame is ready.
        h.post(this::drawFrame);
        Thread.sleep(300);
        setStack(phys, OUR_STACK);
        System.out.println("running: out " + outW + "x" + outH + ", draw " + drawW + "x" + drawH + ", capture " + capW + "x" + capH + ", logical " + logicalW + "x" + logicalH);

        long end = seconds > 0 ? System.currentTimeMillis() + seconds * 1000 : Long.MAX_VALUE;
        long lastStack = 0, lastStatus = 0;
        while (running && System.currentTimeMillis() < end) {
            Thread.sleep(30); // shape changes show on the TV within ~30 ms while dragging
            if (readConfig(false)) h.post(this::drawFrame);
            long now = System.currentTimeMillis();
            // The framework re-applies display 0's layer stack on display changes; claim it back.
            if (now - lastStack > reclaimMs) { setStack(phys, OUR_STACK); lastStack = now; }
            if (now - lastStatus > 1000) { if (OFF.exists()) break; writeStatus(); lastStatus = now; }
        }
        cleanup();
        System.exit(0);
    }

    synchronized void cleanup() {
        if (!running && phys == null) return;
        running = false;
        try { if (phys != null) setStack(phys, 0); } catch (Exception ignored) {}
        try { if (virt != null) call(SC(), null, "destroyDisplay", new Class<?>[]{IBinder.class}, virt); } catch (Exception ignored) {}
        try { if (layer != null) { new SurfaceControl.Transaction().setVisibility(layer, false).apply(); layer.release(); } } catch (Throwable ignored) {}
        phys = null;
        writeStatusText("{\"running\":false}");
    }

    // ---------- GL ----------
    void setupGl() throws Exception {
        // Our own layer, on our private layer stack, full output size.
        Object session = Class.forName("android.view.SurfaceSession").getConstructor().newInstance();
        Class<?> builderCls = Class.forName("android.view.SurfaceControl$Builder");
        Object b = builderCls.getConstructor(session.getClass()).newInstance(session);
        call(builderCls, b, "setName", new Class<?>[]{String.class}, "crtwarp");
        call(builderCls, b, "setBufferSize", new Class<?>[]{int.class, int.class}, drawW, drawH);
        call(builderCls, b, "setOpaque", new Class<?>[]{boolean.class}, true);
        layer = (SurfaceControl) call(builderCls, b, "build", new Class<?>[0]);
        SurfaceControl.Transaction t = new SurfaceControl.Transaction();
        call(SurfaceControl.Transaction.class, t, "setLayerStack", new Class<?>[]{SurfaceControl.class, int.class}, layer, OUR_STACK);
        // Layer stacks are in interface (logical) pixels; our buffer is full output resolution, so scale it
        // down to cover exactly the logical screen (the display then scales it back up to the TV output).
        call(SurfaceControl.Transaction.class, t, "setMatrix", new Class<?>[]{SurfaceControl.class, float.class, float.class, float.class, float.class},
                layer, (float) logicalW / drawW, 0f, 0f, (float) logicalH / drawH);
        t.setLayer(layer, Integer.MAX_VALUE - 1).setVisibility(layer, true).apply();
        outSurface = new Surface(layer);

        egl = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
        int[] v = new int[2];
        EGL14.eglInitialize(egl, v, 0, v, 1);
        int[] attrs = {EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8,
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT, EGL14.EGL_NONE};
        EGLConfig[] cfg = new EGLConfig[1]; int[] n = new int[1];
        EGL14.eglChooseConfig(egl, attrs, 0, cfg, 0, 1, n, 0);
        ctx = EGL14.eglCreateContext(egl, cfg[0], EGL14.EGL_NO_CONTEXT, new int[]{EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE}, 0);
        eglSurface = EGL14.eglCreateWindowSurface(egl, cfg[0], outSurface, new int[]{EGL14.EGL_NONE}, 0);
        EGL14.eglMakeCurrent(egl, eglSurface, eglSurface, ctx);
        EGL14.eglSwapInterval(egl, swapInterval);

        program = buildProgram(
                "attribute vec2 aPos; attribute vec4 aTex; uniform mat4 uTexMatrix; varying vec2 vTex;\n" +
                "void main() { gl_Position = vec4(aPos, 0.0, 1.0); vTex = (uTexMatrix * aTex).xy; }",
                "#extension GL_OES_EGL_image_external : require\n" +
                "precision mediump float; uniform samplerExternalOES sTex; varying vec2 vTex;\n" +
                "void main() { gl_FragColor = texture2D(sTex, vTex); }");
        aPos = GLES20.glGetAttribLocation(program, "aPos");
        aTex = GLES20.glGetAttribLocation(program, "aTex");
        uTexMatrix = GLES20.glGetUniformLocation(program, "uTexMatrix");

        int[] tex = new int[1];
        GLES20.glGenTextures(1, tex, 0);
        texId = tex[0];
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, texId);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
        capTex = new SurfaceTexture(texId);
        capTex.setDefaultBufferSize(capW, capH);
        capSurface = new Surface(capTex);

        // Mirror layer stack 0 (what apps draw) into our texture.
        virt = (IBinder) call(SC(), null, "createDisplay", new Class<?>[]{String.class, boolean.class}, "crtwarp-capture", true);
        open();
        try {
            call(SC(), null, "setDisplaySurface", new Class<?>[]{IBinder.class, Surface.class}, virt, capSurface);
            call(SC(), null, "setDisplayProjection", new Class<?>[]{IBinder.class, int.class, Rect.class, Rect.class},
                    virt, 0, new Rect(0, 0, logicalW, logicalH), new Rect(0, 0, capW, capH));
            call(SC(), null, "setDisplayLayerStack", new Class<?>[]{IBinder.class, int.class}, virt, 0);
        } finally { close(); }
    }

    void drawFrame() {
        if (!running || egl == null) return;
        if (newFrame) { capTex.updateTexImage(); newFrame = false; }
        capTex.getTransformMatrix(texMatrix);
        if (meshDirty) { buildMesh(); meshDirty = false; }
        GLES20.glViewport(0, 0, drawW, drawH);
        GLES20.glClearColor(0, 0, 0, 1);
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
        GLES20.glUseProgram(program);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, texId);
        GLES20.glUniformMatrix4fv(uTexMatrix, 1, false, texMatrix, 0);
        mesh.position(0);
        GLES20.glVertexAttribPointer(aPos, 2, GLES20.GL_FLOAT, false, 16, mesh);
        GLES20.glEnableVertexAttribArray(aPos);
        mesh.position(2);
        GLES20.glVertexAttribPointer(aTex, 2, GLES20.GL_FLOAT, false, 16, mesh);
        GLES20.glEnableVertexAttribArray(aTex);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLES, 0, meshVerts);
        EGL14.eglSwapBuffers(egl, eglSurface);
        frames++; statFrames++;
        long now = System.nanoTime();
        if (now - statT0 > 2_000_000_000L) {
            fps = statFrames * 1e9f / (now - statT0); statFrames = 0; statT0 = now;
            System.out.println(String.format(java.util.Locale.ROOT, "fps %.1f", fps));
        }
    }

    // ---------- geometry ----------
    /** Where source point (u, v) in [0,1]^2 lands on the output, as fractions (x right, y down). */
    float[] warp(float u, float v, double[] H) {
        if (round > 0) { float[] r = roundCorners(u, v, round); u = r[0]; v = r[1]; }
        double w = H[6] * u + H[7] * v + H[8];
        float x = (float) ((H[0] * u + H[1] * v + H[2]) / w);
        float y = (float) ((H[3] * u + H[4] * v + H[5]) / w);
        float[] b = bow;
        float fu = 4 * u * (1 - u), fv = 4 * v * (1 - v);
        y += -b[0] * fu * (1 - v);  // top edge: + bows up (outward)
        x += b[1] * fv * u;         // right edge: + bows right
        y += b[2] * fu * v;         // bottom edge: + bows down
        x += -b[3] * fv * (1 - u);  // left edge: + bows left
        return new float[]{x, y};
    }

    /**
     * Pulls the picture's corners in along rays from the centre so its outline becomes a rectangle with
     * rounded corners (radius r of the height, 16:9 proportions). Points near the outline move fully, the
     * middle hardly at all, so nothing is cut off: the corners are squeezed to follow the tube's glass.
     */
    static float[] roundCorners(float u, float v, float r) {
        double a = 2 * u - 1, b = 2 * v - 1, m = Math.max(Math.abs(a), Math.abs(b));
        if (m < 1e-6) return new float[]{u, v};
        double rx = Math.min(1, 2 * r * 9 / 16), ry = Math.min(1, 2 * r); // radii in [-1,1] units
        double dx = a / m, dy = b / m;                                     // where this ray meets the square
        if (Math.abs(dx) <= 1 - rx || Math.abs(dy) <= 1 - ry) return new float[]{u, v}; // straight part
        double cx = Math.signum(dx) * (1 - rx), cy = Math.signum(dy) * (1 - ry);
        // solve ((t*dx - cx)/rx)^2 + ((t*dy - cy)/ry)^2 = 1 for the far t
        double A = dx * dx / (rx * rx) + dy * dy / (ry * ry);
        double B = -2 * (dx * cx / (rx * rx) + dy * cy / (ry * ry));
        double C = cx * cx / (rx * rx) + cy * cy / (ry * ry) - 1;
        double disc = Math.max(0, B * B - 4 * A * C);
        double k = Math.min(1, (-B + Math.sqrt(disc)) / (2 * A));
        double f = 1 - (1 - k) * Math.pow(m, 4); // fade the squeeze in towards the outline
        return new float[]{(float) ((a * f + 1) / 2), (float) ((b * f + 1) / 2)};
    }

    void buildMesh() {
        double[] H = homography(corners);
        meshVerts = GRID_X * GRID_Y * 6;
        ByteBuffer bb = ByteBuffer.allocateDirect(meshVerts * 16).order(ByteOrder.nativeOrder());
        FloatBuffer fb = bb.asFloatBuffer();
        for (int j = 0; j < GRID_Y; j++) {
            for (int i = 0; i < GRID_X; i++) {
                float u0 = (float) i / GRID_X, u1 = (float) (i + 1) / GRID_X;
                float v0 = (float) j / GRID_Y, v1 = (float) (j + 1) / GRID_Y;
                float[][] q = {{u0, v0}, {u1, v0}, {u1, v1}, {u0, v0}, {u1, v1}, {u0, v1}};
                for (float[] p : q) {
                    float[] o = warp(p[0], p[1], H);
                    // output fraction -> clip space (y up); source v -> texture t (SurfaceTexture is bottom-up)
                    fb.put(o[0] * 2 - 1).put(1 - o[1] * 2).put(p[0]).put(1 - p[1]);
                }
            }
        }
        fb.position(0);
        mesh = fb;
    }

    /** Homography mapping the unit square (0,0),(1,0),(1,1),(0,1) to the four corners. */
    static double[] homography(float[] c) {
        double x0 = c[0], y0 = c[1], x1 = c[2], y1 = c[3], x2 = c[4], y2 = c[5], x3 = c[6], y3 = c[7];
        double dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
        double sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
        double g, h;
        if (Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9) { g = 0; h = 0; }
        else {
            double den = dx1 * dy2 - dx2 * dy1;
            g = (sx * dy2 - dx2 * sy) / den;
            h = (dx1 * sy - sx * dy1) / den;
        }
        return new double[]{x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1};
    }

    // ---------- config / status ----------
    boolean readConfig(boolean first) {
        String text;
        try { text = CONFIG.exists() ? new String(Files.readAllBytes(CONFIG.toPath()), StandardCharsets.UTF_8) : ""; }
        catch (Exception e) { return false; } // mid-replace; try again next round
        if (!first && text.equals(configText)) return false;
        configText = text;
        if (first) { capW = 1024; capH = 576; } // the interface size: least work for the GPU, all the detail a 14" tube shows
        try {
            if (!text.isEmpty()) {
                JSONObject j = new JSONObject(text);
                JSONArray c = j.optJSONArray("corners");
                if (c != null && c.length() == 8) { float[] k = new float[8]; for (int i = 0; i < 8; i++) k[i] = (float) c.getDouble(i); corners = k; }
                JSONArray b = j.optJSONArray("bow");
                if (b != null && b.length() == 4) { float[] k = new float[4]; for (int i = 0; i < 4; i++) k[i] = (float) b.getDouble(i); bow = k; }
                round = (float) Math.max(0, Math.min(0.4, j.optDouble("round", 0)));
                JSONArray cap = j.optJSONArray("capture");
                if (first && cap != null && cap.length() == 2) { capW = cap.getInt(0); capH = cap.getInt(1); }
                JSONArray dr = j.optJSONArray("draw");
                if (first && dr != null && dr.length() == 2) { drawW = dr.getInt(0); drawH = dr.getInt(1); }
                reclaimMs = j.optInt("reclaimMs", reclaimMs);
                if (first) swapInterval = j.optInt("swapInterval", swapInterval);
            }
        } catch (Exception e) { System.out.println("bad config: " + e); }
        meshDirty = true;
        return true;
    }

    void writeStatus() {
        writeStatusText(String.format(java.util.Locale.ROOT, "{\"running\":true,\"fps\":%.1f,\"frames\":%d,\"out\":[%d,%d],\"capture\":[%d,%d]}",
                fps, frames, outW, outH, capW, capH));
    }
    static void writeStatusText(String s) {
        try (FileOutputStream o = new FileOutputStream(STATUS)) { o.write(s.getBytes(StandardCharsets.UTF_8)); } catch (Exception ignored) {}
        STATUS.setReadable(true, false);
    }

    // ---------- helpers ----------
    static int[] parseSize(String line) {
        String[] p = line.substring(line.indexOf(':') + 1).trim().split("x");
        return new int[]{Integer.parseInt(p[0].trim()), Integer.parseInt(p[1].trim())};
    }
    static String shell(String cmd) throws Exception {
        Process p = new ProcessBuilder("sh", "-c", cmd).redirectErrorStream(true).start();
        String out = new String(readAll(p.getInputStream()), StandardCharsets.UTF_8);
        p.waitFor();
        return out;
    }
    static byte[] readAll(java.io.InputStream in) throws Exception {
        java.io.ByteArrayOutputStream o = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[4096]; int n;
        while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
        return o.toByteArray();
    }
    static int buildProgram(String vs, String fs) {
        int p = GLES20.glCreateProgram();
        GLES20.glAttachShader(p, shader(GLES20.GL_VERTEX_SHADER, vs));
        GLES20.glAttachShader(p, shader(GLES20.GL_FRAGMENT_SHADER, fs));
        GLES20.glLinkProgram(p);
        int[] ok = new int[1];
        GLES20.glGetProgramiv(p, GLES20.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) throw new RuntimeException("link: " + GLES20.glGetProgramInfoLog(p));
        return p;
    }
    static int shader(int type, String src) {
        int s = GLES20.glCreateShader(type);
        GLES20.glShaderSource(s, src);
        GLES20.glCompileShader(s);
        int[] ok = new int[1];
        GLES20.glGetShaderiv(s, GLES20.GL_COMPILE_STATUS, ok, 0);
        if (ok[0] == 0) throw new RuntimeException("shader: " + GLES20.glGetShaderInfoLog(s));
        return s;
    }
}
