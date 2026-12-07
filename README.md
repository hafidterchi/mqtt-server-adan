# Salat MQTT
Sur un LXC Debian/Ubuntu Proxmox (avec Docker) :
    docker compose up -d --build
Web : http://IP:3000 — MQTT : IP:1883
Topics : salat/fajr, salat/dhuhr, salat/asr, salat/maghrib, salat/isha, salat/sunrise (JSON), salat/event (toutes), salat/state (retenu), salat/planning (retenu).
Test : mosquitto_sub -h IP -t 'salat/#' -v
Ville/méthode : variables LAT, LON, CITY, METHOD dans docker-compose.yml.
Mawaqit : renseigner MAWAQIT_URL (slug de la mosquée) dans docker-compose.yml ; sinon calcul local.
