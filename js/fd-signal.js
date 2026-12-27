/*
 * FrameDock TV — encrypted mailbox between the phone page and the TV.
 * The same file is used on both sides (launcher/js and the phone page): keep the two copies identical.
 *
 * Why: neither side can run a server the other can reach. Two public MQTT brokers carry small messages over
 * WebSocket; both get every message, the receiver drops the duplicate. (ntfy.sh did this until it began to
 * refuse messages sent from web pages, December 2026.)
 * Public brokers can be read by anyone, so everything is encrypted: the mailbox name and the AES-GCM key are both
 * derived from the pairing secret in the QR code. Messages that are old, repeated or not encrypted with that
 * key are ignored. The heavy traffic (touchpad, state) still goes straight over Wi-Fi: see fd-touch.js.
 *
 * FDSignal.start(secret, 'tv' | 'phone', function (text) {…});  FDSignal.send(text) → Promise<boolean>
 * Chromium 69: ES5.
 */
(function (window) {
    'use strict';

    var BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
    var MAX_AGE = 5 * 60000, WAIT = 12000;
    var enc = new TextEncoder(), dec = new TextDecoder();

    function rnd(n) { return crypto.getRandomValues(new Uint8Array(n)); }
    function hex(u) { return Array.prototype.map.call(u, function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
    function join(list) {
        var n = 0, o = 0; list.forEach(function (a) { n += a.length; });
        var r = new Uint8Array(n); list.forEach(function (a) { r.set(a, o); o += a.length; });
        return r;
    }
    function str(s) { var b = enc.encode(s); return join([[b.length >> 8, b.length & 255], b]); }
    function packet(type, body) {
        var len = [], n = body.length;
        do { var d = n % 128; n = Math.floor(n / 128); len.push(n ? d | 128 : d); } while (n);
        return join([[type], len, body]);
    }

    function Link(url, owner) { this.url = url; this.owner = owner; this.ready = false; this.wait = 1000; this.open(); }
    Link.prototype.open = function () {
        var self = this, ws;
        clearTimeout(this.retry);
        try { ws = new WebSocket(this.url, 'mqtt'); } catch (e) { this.again(); return; }
        ws.binaryType = 'arraybuffer';
        this.ws = ws; this.buf = new Uint8Array(0); this.seen = Date.now();
        ws.onopen = function () {
            // MQTT 3.1.1 CONNECT: clean session, keep-alive 60 s
            ws.send(packet(0x10, join([str('MQTT'), [4, 2, 0, 60], str('fd' + hex(rnd(9)))])));
        };
        ws.onmessage = function (ev) { self.seen = Date.now(); self.read(new Uint8Array(ev.data)); };
        ws.onclose = function () { if (self.ws === ws) self.again(); };
        clearInterval(this.beat);
        this.beat = setInterval(function () {
            if (Date.now() - self.seen > 65000) { self.drop(); return; }          // the TV slept or the Wi-Fi changed
            if (self.ready) try { ws.send(new Uint8Array([0xC0, 0])); } catch (e) {}
        }, 25000);
    };
    Link.prototype.drop = function () { var w = this.ws; this.ws = null; try { w.close(); } catch (e) {} this.again(); };
    Link.prototype.again = function () {
        var self = this;
        this.ready = false; clearInterval(this.beat); clearTimeout(this.retry);
        this.retry = setTimeout(function () { self.open(); }, this.wait);
        this.wait = Math.min(this.wait * 2, 60000);
    };
    Link.prototype.read = function (chunk) {
        var b = this.buf = join([this.buf, chunk]);
        for (;;) {
            var len = 0, mul = 1, i = 1, d;
            do { if (i >= b.length) { this.buf = b; return; } d = b[i++]; len += (d & 127) * mul; mul *= 128; } while (d & 128);
            if (b.length < i + len) { this.buf = b; return; }
            this.packet(b[0], b.subarray(i, i + len));
            b = b.slice(i + len);
        }
    };
    Link.prototype.packet = function (head, body) {
        var type = head >> 4;
        if (type === 2) {                                                         // CONNACK → SUBSCRIBE to our mailbox
            if (body[1] !== 0) { this.drop(); return; }
            this.ws.send(packet(0x82, join([[0, 1], str(this.owner.inbox), [0]])));
        } else if (type === 9) {                                                  // SUBACK
            this.ready = true; this.wait = 1000; this.owner.flush();
        } else if (type === 3) {                                                  // PUBLISH
            var n = body[0] * 256 + body[1], at = 2 + n + ((head >> 1) & 3 ? 2 : 0);
            this.owner.incoming(body.slice(at));
        }
    };

    var S = {
        links: [], queue: [], known: {}, key: null, inbox: '', outbox: '',

        start: function (secret, role, onText) {
            if (this.started || !secret || !window.crypto || !crypto.subtle) return;
            this.started = true; this.onText = onText;
            var self = this;
            crypto.subtle.importKey('raw', enc.encode(secret), 'PBKDF2', false, ['deriveBits'])
                .then(function (k) { return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('framedock-tv-link-1'), iterations: 100000 }, k, 512); })
                .then(function (bits) {
                    var b = new Uint8Array(bits), box = 'framedock/' + hex(b.slice(0, 16)) + '/';
                    self.inbox = box + role; self.outbox = box + (role === 'tv' ? 'phone' : 'tv');
                    return crypto.subtle.importKey('raw', b.slice(32), 'AES-GCM', false, ['encrypt', 'decrypt']);
                })
                .then(function (k) { self.key = k; self.links = BROKERS.map(function (u) { return new Link(u, self); }); });
        },
        ready: function () { return this.links.some(function (l) { return l.ready; }); },

        // true: handed to at least one broker; false: no connection within 12 s.
        send: function (text) {
            var self = this;
            return new Promise(function (resolve) {
                var item = { text: String(text), until: Date.now() + WAIT, done: resolve };
                self.queue.push(item);
                setTimeout(function () { var i = self.queue.indexOf(item); if (i !== -1) { self.queue.splice(i, 1); resolve(false); } }, WAIT);
                self.flush();
            });
        },
        flush: function () {
            if (!this.key || !this.ready()) return;
            var self = this;
            this.queue.splice(0).forEach(function (item) {
                var iv = rnd(12), body = enc.encode(JSON.stringify({ n: hex(rnd(8)), at: Date.now(), to: self.outbox.split('/')[2], m: item.text }));
                crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, self.key, body).then(function (ct) {
                    var p = packet(0x30, join([str(self.outbox), iv, new Uint8Array(ct)])), ok = false;
                    self.links.forEach(function (l) { if (l.ready) try { l.ws.send(p); ok = true; } catch (e) {} });
                    item.done(ok);
                }).catch(function () { item.done(false); });
            });
        },
        incoming: function (data) {
            var self = this;
            if (data.length < 29) return;
            crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, this.key, data.slice(12)).then(function (plain) {
                var o = JSON.parse(dec.decode(plain)), now = Date.now();
                if (o.to !== self.inbox.split('/')[2] || Math.abs(now - o.at) > MAX_AGE || self.known[o.n]) return;
                self.known[o.n] = now;
                Object.keys(self.known).forEach(function (k) { if (now - self.known[k] > 2 * MAX_AGE) delete self.known[k]; });
                self.onText(o.m);
            }).catch(function () {});                                             // not ours: ignore
        },
        // The phone page came back to the front: do not wait for the retry timer.
        wake: function () { this.links.forEach(function (l) { if (!l.ready) { l.wait = 1000; if (!l.ws || l.ws.readyState > 1) l.open(); } }); }
    };

    window.FDSignal = S;
})(window);
