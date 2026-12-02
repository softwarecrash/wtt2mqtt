// SPDX-License-Identifier: GPL-3.0-or-later
#include <Arduino.h>
#include "Config.h"
#include "Network.h"
#include "Runtime.h"
#include <Heater.h>
#include "RxTiming.h"
#include <ProtocolScan.h>
#include <PsaKwp.h>
#include <driver/gpio.h>
#include <WiFi.h>
#include <esp32-hal-rgb-led.h>
static Config config;
class UartPort final: public wtt::Port {
    // Isolate GPIO edge instrumentation from the UART receive path.
    static constexpr bool CaptureRxEdges = false;
    HardwareSerial serial_{1}; bool attached_ = false;
    std::atomic<uint32_t> errors_[6]{};
    portMUX_TYPE timingMux_ = portMUX_INITIALIZER_UNLOCKED;
    RxTiming timing_;
    uint8_t rxPin_ = WTT_DEFAULT_RX_GPIO;
    bool timingActive_ = false;
    bool wakeTiming_ = false, wakeInitialHigh_ = true;
    uint32_t wakeAt_ = 0;
    static void ARDUINO_ISR_ATTR rxChanged(void* context) {
        auto* self = static_cast<UartPort*>(context);
        uint32_t now = micros(); bool high = digitalRead(self->rxPin_);
        portENTER_CRITICAL_ISR(&self->timingMux_);
        if (self->timingActive_) self->timing_.edge(now,high);
        bool limit = self->timing_.edges >= RxTiming::Limit;
        portEXIT_CRITICAL_ISR(&self->timingMux_);
        if (limit) gpio_intr_disable(static_cast<gpio_num_t>(self->rxPin_));
    }
public:
    void drive(bool high) override {
        if (attached_) {
            if (CaptureRxEdges) detachInterrupt(rxPin_);
            serial_.end();
            attached_ = false;
        }
        // RXD is open-drain. Keep a defined idle level while UART is detached.
        rxPin_=config.rx; pinMode(rxPin_,INPUT_PULLUP);
        pinMode(config.tx,OUTPUT); digitalWrite(config.tx,high ? HIGH : LOW);
    }
    void uart() override {
        configure(2400,true);
    }
    bool configure(uint32_t baud, bool even) override {
        if (attached_) {
            if (CaptureRxEdges) detachInterrupt(rxPin_);
            serial_.end();
        }
        serial_.begin(baud,even ? SERIAL_8E1 : SERIAL_8N1,config.rx,config.tx); attached_ = true;
        rxPin_ = config.rx;
        // Apply after begin(): UART pin setup may reset the GPIO pull mode.
        // Do not use pinMode here, which could change the UART pin routing.
        gpio_set_pull_mode(static_cast<gpio_num_t>(rxPin_),GPIO_PULLUP_ONLY);
        if (CaptureRxEdges) {
            attachInterruptArg(rxPin_,rxChanged,this,CHANGE);
            gpio_intr_disable(static_cast<gpio_num_t>(rxPin_));
        }
        // HardwareSerial::end() clears this callback, so reattach after each break.
        // The driver task only increments counters; USB/logging stay in our loop.
        serial_.onReceiveError([this](hardwareSerial_error_t error) {
            unsigned index = static_cast<unsigned>(error);
            if (index > 0 && index < 6) errors_[index].fetch_add(1,std::memory_order_relaxed);
        });
        return true;
    }
    int read() override { return attached_ && serial_.available() ? serial_.read() : -1; }
    void timing(const char* label,bool start) override {
        if (!CaptureRxEdges) return;
        if(start) {
            rxPin_=config.rx;
            if(!attached_) { pinMode(rxPin_,INPUT_PULLUP); attachInterruptArg(rxPin_,rxChanged,this,CHANGE); }
            gpio_intr_disable(static_cast<gpio_num_t>(rxPin_));
            portENTER_CRITICAL(&timingMux_);
            wakeAt_=micros(); wakeInitialHigh_=digitalRead(rxPin_);
            timing_.start(wakeAt_,wakeInitialHigh_); timingActive_=wakeTiming_=true;
            portEXIT_CRITICAL(&timingMux_);
            gpio_intr_enable(static_cast<gpio_num_t>(rxPin_));
        } else if(wakeTiming_) {
            gpio_intr_disable(static_cast<gpio_num_t>(rxPin_));
            portENTER_CRITICAL(&timingMux_);
            timingActive_=false; RxTiming captured=timing_; wakeTiming_=false;
            portEXIT_CRITICAL(&timingMux_);
            uint32_t end=micros(); captured.finish(end);
            char samples[145]{}; size_t pos=0;
            for(unsigned i=0;i<captured.stored && pos+13<sizeof samples;++i)
                pos+=snprintf(samples+pos,sizeof(samples)-pos,"%c%lu ",captured.sampleHigh[i]?'H':'L',(unsigned long)captured.duration[i]);
            logLine("%s us=%lu RX=%s->%s edges=%u low_max_us=%lu samples_us=%s%s",label,(unsigned long)(end-wakeAt_),wakeInitialHigh_?"H":"L",digitalRead(rxPin_)?"H":"L",captured.edges,(unsigned long)captured.longestLow,samples,captured.edges>=RxTiming::Limit?" [limit]":"");
        }
    }
    void write(const uint8_t* b,size_t n) override {
        if (!CaptureRxEdges) {
            serial_.write(b,n);
            return;
        }
        wakeTiming_=false;
        portENTER_CRITICAL(&timingMux_);
        timing_.start(micros(),digitalRead(rxPin_)); timingActive_ = true;
        portEXIT_CRITICAL(&timingMux_);
        gpio_intr_enable(static_cast<gpio_num_t>(rxPin_));
        serial_.write(b,n);
    }
    void writePart(const uint8_t* b,size_t n) override { serial_.write(b,n); }
    void reportErrors() {
        RxTiming timing;
        if (CaptureRxEdges) {
            gpio_intr_disable(static_cast<gpio_num_t>(rxPin_));
            portENTER_CRITICAL(&timingMux_);
            timingActive_ = false;
            timing = timing_;
            portEXIT_CRITICAL(&timingMux_);
            timing.finish(micros());
        }
        uint32_t counts[6]{};
        for (unsigned i=1; i<6; ++i) counts[i]=errors_[i].exchange(0,std::memory_order_relaxed);
        logLine("UART since last result: parity=%lu frame=%lu break=%lu fifo=%lu buffer=%lu RX=%s",
                (unsigned long)counts[UART_PARITY_ERROR],(unsigned long)counts[UART_FRAME_ERROR],
                (unsigned long)counts[UART_BREAK_ERROR],(unsigned long)counts[UART_FIFO_OVF_ERROR],
                (unsigned long)counts[UART_BUFFER_FULL_ERROR],digitalRead(config.rx) ? "HIGH":"LOW");
        if (!CaptureRxEdges) return;
        char samples[145]{}; size_t pos=0;
        for (unsigned i=0; i<timing.stored && pos+13<sizeof samples; ++i)
            pos+=snprintf(samples+pos,sizeof(samples)-pos,"%c%lu ",timing.sampleHigh[i] ? 'H':'L',(unsigned long)timing.duration[i]);
        logLine("RX_TIMING edges=%u low_max_us=%lu samples_us=%s%s",timing.edges,(unsigned long)timing.longestLow,
                samples,timing.edges>=RxTiming::Limit ? " [limit]":"");
    }
};
static UartPort port;
static wtt::Bus bus(port);
static wtt::Heater heater(bus);
static wtt::ProtocolScan scanner(port);
static wtt::PsaKwp psa(port);
static bool scanPending = false;
static bool startupDetection = false;
static uint32_t lastPsaRecovery = 0;
static int8_t activeProtocol = -1;
static char psaIdentificationRaw[85]{};
static void copyPsaState(const wtt::Snapshot& from,wtt::Snapshot& to) {
    to.psaOnline=from.psaOnline; to.psaMeasurementsValid=from.psaMeasurementsValid; to.psaFaultsValid=from.psaFaultsValid;
    to.psaTemperatureC=from.psaTemperatureC; to.psaSupplyVoltage=from.psaSupplyVoltage;
    to.psaAt=from.psaAt; to.psaMeasurementAt=from.psaMeasurementAt; to.psaFaultAt=from.psaFaultAt;
    to.psaFailures=from.psaFailures; to.psaSuccesses=from.psaSuccesses; to.psaValidMask=from.psaValidMask;
    to.psaFaultCount=from.psaFaultCount;
    memcpy(to.psaRaw,from.psaRaw,sizeof to.psaRaw); memcpy(to.psaRaw2,from.psaRaw2,sizeof to.psaRaw2);
    memcpy(to.psaDurationMinutes,from.psaDurationMinutes,sizeof to.psaDurationMinutes);
    memcpy(to.psaFaultCodes,from.psaFaultCodes,sizeof to.psaFaultCodes);
    memcpy(to.psaFaultExtra,from.psaFaultExtra,sizeof to.psaFaultExtra);
    memcpy(to.psaFaultCommonCodes,from.psaFaultCommonCodes,sizeof to.psaFaultCommonCodes);
}
static int configuredProfile(const String& mode) {
    if(mode=="wbus") return 0;
    if(mode=="ttckwp25") return 1;
    if(mode=="ttckwp30") return 2;
    if(mode=="ttcwtt") return 3;
    if(mode=="fiat") return 4;
    if(mode=="psa") return 5;
    if(mode=="bmw") return 6;
    return -1;
}
static void configureProtocolUart(int profile) {
    if(profile==0) port.configure(2400,true);
    else if(profile==6) port.configure(9600,true);
    else if(profile>0) port.configure(10400,false);
    else port.uart();
}
static const char* activeProtocolName() {
    return activeProtocol<0 ? "No protocol detected" : wtt::ProtocolScan::name(unsigned(activeProtocol));
}
static void trace(const char* direction,const uint8_t* b,size_t n) {
    char text[193]; size_t k = 0;
    for (size_t i = 0; i < n && k + 3 < sizeof text; ++i) k += snprintf(text+k,sizeof(text)-k,"%02X ",b[i]);
    text[k] = 0; logLine("BUS %s %s",direction,text);
}
static void busResult(const wtt::Result& result) {
    logLine("W-Bus RESULT cmd=%02X %s echo=%u/%u received=%u elapsed=%u ms",result.cmd,wtt::errorText(result.error),
            result.echoLength,result.txLength,result.wireLength,result.durationMs);
    if (result.error == wtt::Error::EchoMismatch)
        logLine("W-Bus ECHO mismatch index=%u expected=%02X received=%02X",result.echoIndex,result.expectedEcho,result.actualEcho);
    port.reportErrors();
}
static void scanResult(unsigned profile,unsigned result) {
    logLine("SCAN profile=%u %s result=%s",profile+1,wtt::ProtocolScan::name(profile),wtt::ProtocolScan::outcome(result));
    if(startupDetection && activeProtocol<0 && result==wtt::ProtocolScan::Positive) activeProtocol=int8_t(profile);
    port.reportErrors();
}
static void scanAttempt(unsigned profile,uint8_t service,unsigned result,size_t received,bool echo) {
    logLine("SCAN attempt profile=%u service=%02X result=%s bytes=%u echo=%s",profile+1,service,wtt::ProtocolScan::outcome(result),unsigned(received),echo?"complete":"missing/mismatch");
}
static void scanPsaIdentification(const uint8_t* bytes,size_t n) {
    if(!bytes || !n) return;
    size_t pos=0;
    for(size_t i=0;i<n && pos+3<sizeof psaIdentificationRaw;++i)
        pos+=snprintf(psaIdentificationRaw+pos,sizeof(psaIdentificationRaw)-pos,"%02X%s",bytes[i],i+1<n?" ":"");
    logLine("PSA identification response validated: %s",psaIdentificationRaw);
}
static void updateStatusLed(const Network& network) {
    constexpr int pin = WTT_STATUS_LED_GPIO;
    if (pin < 0 || config.rx == pin || config.tx == pin) return;
    static uint32_t lastUpdate = 0, lastColor = 0xFFFFFFFF;
    const uint32_t now = millis();
    if (!wtt::elapsed(now,lastUpdate,125)) return;
    lastUpdate = now;
    const auto state = heaterSnapshot();
    const bool blink = (now / 500) % 2 == 0;
    const bool heaterOnline = state.online || state.psaOnline;
    uint32_t color;
    if (otaActive.load()) color = blink ? 0x140018 : 0;
    else if (WiFi.status() != WL_CONNECTED) color = blink ? 0x000018 : 0;
    else if (state.protocolDetectionActive || state.scanActive) color = blink ? 0x001616 : 0;
    else if (!heaterOnline) color = 0x180000;
    else if (!config.broker.isEmpty() && !network.mqttConnected()) color = 0x181000;
    else color = 0x001800;
    if (color == lastColor) return;
    neopixelWrite(static_cast<uint8_t>(pin), uint8_t(color >> 16), uint8_t(color >> 8), uint8_t(color));
    lastColor = color;
}
static void networkTask(void*) {
    static_assert(configUSE_PREEMPTION == 1 && configUSE_TIME_SLICING == 1,
                  "Network worker requires preemptive time slicing with IDLE0");
    Network network(config); network.begin();
    // Always block for at least one tick, even if pdMS_TO_TICKS(2) rounds to zero.
    const TickType_t pause = pdMS_TO_TICKS(2) > 0 ? pdMS_TO_TICKS(2) : 1;
    for (;;) { updateStatusLed(network); network.tick(); vTaskDelay(pause); }
}
void setup() {
    Serial.begin(115200); Serial.setTxTimeoutMs(0); config.begin();
    logLine("WTT2MQTT 0.1.0; 4 MB dual OTA; no filesystem; no PSRAM");
    // Credentials are deliberately not written to the web-visible ring log; request over USB.
    commandQueue = xQueueCreate(8,sizeof(Command));
    if (!commandQueue) { logLine("FATAL command queue allocation failed"); return; }
    bus.trace = trace; bus.completed = busResult; heater.begin(millis()); storeSnapshot(heater.snapshot());
    scanner.trace = trace; scanner.report = scanResult; scanner.attempt = scanAttempt;
    psa.trace = trace;
    scanner.psaIdentification = scanPsaIdentification;
    int onlyProfile=configuredProfile(config.protocol);
    startupDetection=true; activeProtocol=-1; psaIdentificationRaw[0]=0;
    scanRecording(true); scanner.start(millis(),onlyProfile,config.protocol=="auto");
    logLine("Startup protocol detection started: mode=%s profile=%s; build %s %s",config.protocol.c_str(),onlyProfile<0?"all":wtt::ProtocolScan::name(unsigned(onlyProfile)),__DATE__,__TIME__);
    logLine("Transceiver UART pins: RX=%u TX=%u; UART errors + RX_TIMING enabled",config.rx,config.tx);
    // Arduino 2.0.17 Stream::timedRead() can busy-wait inside WebServer parsing.
    // A higher-priority worker would starve IDLE0 during partial/slow requests.
    // Share priority with IDLE0 so preemptive time slicing keeps its WDT feed alive,
    // including inside handleClient(), before the explicit delay above is reached.
    logLine("Network worker: idle priority (HTTP watchdog fix)");
    if (xTaskCreatePinnedToCore(networkTask,"network",12288,nullptr,tskIDLE_PRIORITY,nullptr,0) != pdPASS) logLine("FATAL network task allocation failed");
}
void loop() {
    uint32_t now = millis(); Command c;
    const bool serviceRequested = otaActive.load();
    if (commandQueue && xQueueReceive(commandQueue,&c,0) == pdTRUE) {
        bool allowed = !(otaActive.load() && c.action != wtt::Action::Stop);
        bool ok = false;
        if(c.action==wtt::Action::Scan) {
            ok=allowed && heater.restartSafe() && !psa.routineBusy() && !scanPending && !scanner.active();
            if(ok) ok=scanRecording(true);
            if(ok) { scanPending=true; psaIdentificationRaw[0]=0; logLine("SCAN queued; normal polling paused; wakeup RX capture + legacy fault read enabled"); }
        } else if(c.action==wtt::Action::CancelScan || c.action==wtt::Action::Stop) {
            scanPending=false; scanner.cancel();
            ok=allowed && (c.action==wtt::Action::CancelScan || (activeProtocol==0 && heater.command(c.action,c.minutes,now)));
        } else if(c.action==wtt::Action::PsaRoutine) {
            ok=allowed && activeProtocol==5 && psaIdentificationRaw[0] && !startupDetection &&
                !scanPending && !scanner.active() && heaterSnapshot().psaOnline && psa.queueRoutine(c.minutes);
        } else if(!scanPending && !scanner.active()) ok=allowed && activeProtocol==0 && heater.command(c.action,c.minutes,now);
        logLine("Command %u %s",unsigned(c.action),ok ? "accepted" : "rejected");
    }
    if(serviceRequested) { scanPending=false; scanner.cancel(); }
    if(!scanner.active() && !startupDetection && activeProtocol==0) heater.tick(now,!scanPending);
    if(scanPending && bus.idle()) { scanPending=false; heater.invalidateCommunication(); scanner.start(now); }
    scanner.tick(now);
    if(scanRecordingActive() && !scanPending && !scanner.active()) {
        if(startupDetection) {
            startupDetection=false;
            configureProtocolUart(activeProtocol);
            logLine("Startup protocol detection complete: selected=%s control=%s",activeProtocolName(),activeProtocol==0?"supported":"read-only profile; no heater control adapter");
            if(activeProtocol==5 && psaIdentificationRaw[0]) psa.begin(now);
        } else {
            configureProtocolUart(activeProtocol);
            if(activeProtocol==5 && psaIdentificationRaw[0]) psa.begin(now);
        }
        logLine("SCAN ended; selected=%s; transcript retained until next scan/reboot.",activeProtocolName());
        scanRecording(false);
    }
    auto snapshot=heater.snapshot(); copyPsaState(heaterSnapshot(),snapshot);
    snapshot.scanActive=scanPending || scanner.active(); snapshot.scanProfile=scanner.profile();
    psa.tick(now,snapshot,activeProtocol==5 && psaIdentificationRaw[0] && !startupDetection && !snapshot.scanActive);
    if(activeProtocol==5 && !snapshot.psaOnline && !startupDetection && !snapshot.scanActive &&
        !serviceRequested && !psa.routineBusy() && wtt::elapsed(now,lastPsaRecovery,10000) &&
        wtt::elapsed(now,snapshot.psaAt,15000) && scanRecording(true)) {
        lastPsaRecovery=now;
        psa.pause();
        psaIdentificationRaw[0]=0;
        logLine("PSA link lost; reopening diagnostic session");
        scanner.start(now,5);
        snapshot.scanActive=scanner.active();
        snapshot.scanProfile=scanner.profile();
    }
    strlcpy(snapshot.protocol,activeProtocolName(),sizeof snapshot.protocol);
    strlcpy(snapshot.psaIdentification,psaIdentificationRaw,sizeof snapshot.psaIdentification);
    snapshot.protocolReady=activeProtocol>=0 && !startupDetection;
    snapshot.protocolControlSupported=snapshot.protocolReady && activeProtocol==0;
    snapshot.protocolDetectionActive=startupDetection || scanPending || scanner.active();
    if(startupDetection)
        strlcpy(snapshot.commandResult,"protocol detection running; heater control paused",sizeof snapshot.commandResult);
    else if(activeProtocol<0)
        strlcpy(snapshot.commandResult,"no supported protocol detected",sizeof snapshot.commandResult);
    else if(activeProtocol!=0)
        snprintf(snapshot.commandResult,sizeof snapshot.commandResult,"%s detected; diagnostics only, control unavailable",activeProtocolName());
    memcpy(snapshot.scanResults,scanner.results(),sizeof snapshot.scanResults);
    // Probe responses never become normal W-Bus telemetry or enable starts.
    if(snapshot.scanActive) { snapshot.online=false; snapshot.sensorsValid=false; }
    storeSnapshot(snapshot); canUpdate = heater.updateSafe(now);
    serviceReady = serviceRequested && !psa.routineBusy() && heater.updateSafe(now);
    restartReady = serviceRequested && !psa.routineBusy() && heater.restartSafe();
    pumpUsbLog();
    // Bounded, local USB commands. Never accept arbitrary bus writes.
    static char line[40]; static size_t pos = 0;
    for (int budget = 0; budget < 40 && Serial.available(); ++budget) {
        char ch = char(Serial.read());
        if (ch == '\n' || ch == '\r') {
            line[pos] = 0;
            if (!strcmp(line,"credentials")) {
                char credentials[170];
                if (config.webAuthEnabled()) snprintf(credentials,sizeof credentials,"HTTP user: %s / password: %s",config.adminUser.c_str(),config.adminPassword.c_str());
                else strlcpy(credentials,"HTTP authentication disabled",sizeof credentials);
                usbLine(credentials);
            } else if (!strcmp(line,"stop")) enqueue(wtt::Action::Stop);
            else if (!strcmp(line,"scan")) enqueue(wtt::Action::Scan);
            else if (!strcmp(line,"scan-stop")) enqueue(wtt::Action::CancelScan);
            else if (!strcmp(line,"diagnose")) enqueue(wtt::Action::Diagnose);
            else if (!strcmp(line,"status")) logLine("status: %s, online=%u, error=%s",heater.snapshot().phase,heater.snapshot().online,wtt::errorText(heater.snapshot().error));
            pos = 0;
        } else if (ch >= 32 && pos < sizeof(line)-1) line[pos++] = ch;
    }
    // Yield to the scheduler; no protocol/network wait in the control loop.
    vTaskDelay(1);
}
