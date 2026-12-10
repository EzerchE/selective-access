[English](README.md) | **Türkçe**

# Otomatik Erişim

Otomatik Erişim, Edge ve Chrome için bir tarayıcı eklentisidir. Çalışan bir proxy’yi bir kez seçtikten sonra normal şekilde gezinin. Desteklenen bir bağlantı hatası yeniden deneme koşullarını karşıladığında eklenti ilgili alan adını kendiliğinden öğrenir ve başarısız ana sayfayı proxy üzerinden yeniden açmayı dener. Diğer siteler doğrudan açılmaya devam eder. **Şimdi geçide al** isteğe bağlı bir kısayoldur.

[Chrome’a ekle](https://chromewebstore.google.com/detail/automatic-access/odfkihlhaeapopopacolhihdjdjbddeh?hl=tr) · [Edge’e ekle](https://microsoftedge.microsoft.com/addons/detail/inlkjdjejdkmegncbjbfdgibghpbkhpf) · [Elle kurulum](#elle-kurulum)

Güncel sürüm: **4.19.7**. [GitHub’dan indir](https://github.com/EzerchE/selective-access/releases/latest). Tam alan adı veya alt alanları içeren site kapsamı ekleyebilirsiniz. [Sürüm notları](RELEASE_NOTES.md).

**Windows yardımcısı 4.19.6**, seçilen Özel ağ ve alt ağda değişen IPv4 adresini izler. Geçit, uyumlu yönlendirilmiş hedeflerde normal TLS bağlantısını kullanabilir.

<img src="assets/store/screenshot-routing.png" alt="Otomatik Erişim temel arayüzü: seçici yönlendirme ve proxy kurulumu" width="620">

## Bu proje neden önemli?

Erişim hataları çoğu zaman yerel veya ağa özgüdür; buna karşılık yaygın çözümler bütün bağlantıları VPN'e yönlendirmek, cihazın DNS yapılandırmasını değiştirmek ya da tek bir DPI uyumluluk profilini geniş kapsamda uygulamaktır. Bu yaklaşımlar, çözümden etkilenmesi gerekmeyen trafiği de kapsayarak ilgisiz gecikme, gizlilik veya uyumluluk sorunları oluşturabilir.

Otomatik Erişim, desteklenen bağlantı hatalarını gözlemler ve gerektiğinde yalnız etkilenen hedefin rotasını değiştirir. Varsayılan olarak tam alan adları kullanılır ve öğrenilen ana sayfaya geleneksel `www` eş adı eklenebilir. **Site veya alan adı ekle** bölümünde **Kök alan adını ve tüm alt alan adlarını dahil et** seçeneğiyle kapsamı genişletebilirsiniz. Yeni siteler öğrenilirken bu kapsamı kullanmak için otomatik alt alan adı seçeneğini açın. Ortak alan adı son ekleri tek rota olarak kullanılamaz. Yoksayılan hedefler doğrudan kalır. Ayrı kök alan adlarındaki hizmetleri tek tek ekleyin.

## Nasıl çalışır?

```mermaid
flowchart LR
    A[Tarayıcı isteği] --> B{Alan adı yönlendirme listesinde mi?}
    B -->|Evet| F[PAC kuralla eşleşen hedefi yönlendirir]
    B -->|Hayır| C{Doğrudan bağlantı çalışıyor mu?}
    C -->|Evet| D[Bağlantı doğrudan kalır]
    C -->|Desteklenen hata| E[Temizlenmiş origin doğrulanır]
    E -->|Erişilebilir| D
    E -->|Hâlâ erişilemiyor| G[Tam alan adını otomatik öğren]
    G --> J[Başarısız ana sayfayı bir kez yeniden dene]
    J --> F
    F --> H[Yapılandırılmış proxy]
```

Eklenti karar katmanıdır; yerel yardımcı ise taşıma katmanıdır. Eklenti normal trafiği yardımcıya göndermez ve yardımcı HTTPS içeriğinin şifresi çözülmüş hâlini göremez.

## Diğer yöntemlerden farkı

| Yaklaşım | Tipik kapsam | Neyi değiştirir? | Hataya göre otomatik seçim |
| --- | --- | --- | --- |
| **Otomatik Erişim** | Edge ve Chrome’da otomatik öğrenilen veya elle seçilen hedefler | Dar kapsamlı PAC ile yapılandırılmış proxy’ye yönlendirme | Evet; hata eşikleri ve temizlenmiş doğrudan origin kontrolüyle |
| **Klasik VPN** | Genellikle cihazın veya seçilen uygulamanın tüm trafiği | Ağ rotası ve çoğunlukla görünen çıkış IP'si/konumu | Hayır; hedefin ihtiyacı olmasa da trafik VPN politikasını izler |
| **Özel DNS / şifreli DNS** | Birçok veya bütün alan adının çözümlemesi | DNS sorgularını hangi çözümleyicinin yanıtladığı | Hayır; DNS tek başına taşıma katmanındaki DPI müdahalesini düzeltemez |
| **Tek başına ByeDPI** | Yerel proxy'ye elle gönderilen veya harici yapılandırmanın kapsadığı trafik | Paket düzeyindeki bağlantı davranışı | Kendi hedef filtreleri ve koşullu yöntemleri vardır; tarayıcı tespiti/arayüzü yapılandırmaya bağlıdır |

Otomatik Erişim bu araçların her senaryodaki yerine geçmez. Farklı bir çıkış ağı gerektiğinde VPN, çözümleyici gizliliği veya DNS arızalarında özel DNS, düşük seviyeli elle kontrol için bağımsız ByeDPI daha uygun olabilir. Bu proje; normal gezinmenin hiç değişmemesi, yalnız doğrulanmış biçimde başarısız olan tarayıcı hedeflerinin yerel uyumluluk yolunu kullanması gereken daha dar senaryoya odaklanır.

## Yönlendirme ve doğrudan erişime dönüş

- Yeni bir otomatik ana sayfa rotası, site seçilen proxy üzerinden yanıt verirse kaydedilir. İki bağlantı da başarısız olursa liste değişmez.
- Bir bağlantının yavaşlaması veya hata vermesi tek başına erişim kısıtlaması kanıtı sayılmaz. Eklenti uygun hataları kontrol eder ve yeniden denemeleri sınırlar. Hata türüne göre, çerezleri ve sayfanın yolunu, sorgusunu veya parçasını göndermeden sitenin kök adresini kontrol edebilir.
- Varsayılan kapsam tam alan adıdır. Bir siteyi daha geniş kapsamda yönlendirmek için **Site veya alan adı ekle** bölümünde **Kök alan adını ve tüm alt alan adlarını dahil et** seçeneğini işaretleyin. Otomatik öğrenmede alt alan adı kapsamı ayrıca açılır ve yeni sitelere uygulanır. Ortak kayıt sınırları ve yoksayılan hedefler kapsam dışında kalır.
- Uygun otomatik HTTPS rotaları, doğrudan bağlantı kontrolleri başarılı olduğunda kaldırılabilir. Elle seçilen ve WebSocket kullanımı saptanan rotalar korunur. [Kurtarma testleri ve sınırlar](tests/ROUTING_PERFORMANCE.md).

## Arayüz

Açılır pencere, açık sekmenin rotasını ve bağlantı durumunu gösterir. Buradan bir hedefi geçide alabilir, listeden çıkarabilir veya yoksayabilirsiniz. Araç çubuğu rozeti bağlantı denetlenirken, yönlendirilirken veya sorun yaşandığında durumu gösterir.

Proxy ayarları ve yerel hata ayıklama günlüğü **Gelişmiş** bölümündedir. **Güncellemeleri kontrol et**, mağaza kurulumlarında tarayıcının güncelleme işlevini kullanır. Elle kurulan kopyalarda GitHub sürümlerini açar.

## Kurulum

[Chrome’a ekle](https://chromewebstore.google.com/detail/automatic-access/odfkihlhaeapopopacolhihdjdjbddeh?hl=tr) · [Edge’e ekle](https://microsoftedge.microsoft.com/addons/detail/inlkjdjejdkmegncbjbfdgibghpbkhpf)

Yükleme tamamlanınca kurulum sekmesi kendiliğinden açılır. Çalışan bir proxy’yi burada seçip kaydedin. Windows’ta projenin açık kaynaklı, ByeDPI tabanlı yerel geçidini öneriyoruz. Kendi uyumlu proxy’nizi de kullanabilirsiniz.

1. [En son kararlı sürümden](https://github.com/EzerchE/selective-access/releases/latest#assets) `selective-access-helper` adlı ZIP paketini indirin.
2. Paketi çıkarıp `helper/install.cmd` dosyasını yönetici olarak çalıştırın.
3. Eklentide **Paketle gelen yerel geçit** seçeneğini seçip kaydedin.

Yardımcı, yerel SOCKS5 geçidini, yönlendirilen istekler için şifreli DNS ve gerektiğinde sistem DNS’ine dönüşü, otomatik başlangıcı ve güvenilir Özel ağda isteğe bağlı paylaşımı içerir. Kaldırmak için `helper/uninstall.cmd` dosyasını yönetici olarak çalıştırın.

### Elle kurulum

Eklentiyi Chrome’a GitHub’dan yüklemek için:

1. [GitHub sürümünden](https://github.com/EzerchE/selective-access/releases/latest#assets) `automatic-access-4.19.7.zip` dosyasını indirin ve bir klasöre çıkarın.
2. Chrome'da `chrome://extensions` sayfasını açın.
3. **Geliştirici modu**nu açın ve **Paketlenmemiş öğe yükle** ile proje klasörünü seçin.
4. Kurulum sekmesinde proxy’nizi seçip kaydedin. Hazır Windows geçidini seçerseniz önce `helper/install.cmd` dosyasına sağ tıklayıp **Yönetici olarak çalıştır** seçeneğini kullanın. Kurulum sekmesini kapattıysanız eklentinin **Gelişmiş** bölümündeki proxy ayarlarını açın.

Yönetici izni yalnız Windows hizmetinin kurulması ve kaldırılması için gerekir. Eklenti yenileme veya ayar değişikliği PowerShell, komut penceresi ya da UAC istemi başlatmaz.

## Yerel ağda paylaşım

Paylaşım isteğe bağlıdır; **her yardımcı kurulumu/güncellemesinden sonra KAPALI** başlar. Normal yerel geçit 127.0.0.1:1080 üzerinde kalır.

1. Sunucu bilgisayarda güncel helper/install.cmd dosyasını yönetici olarak çalıştırın.
2. helper/share.cmd dosyasına çift tıklayın. **1 — ON / AÇ** seçeneğini seçip Windows yönetici onayını verin. Birden fazla uygun Ethernet/Wi-Fi arayüzü varsa birini seçin.
3. Gösterilen SOCKS5 sunucu adresini ve **1082** portunu not edin. **3 — Durum** ile yeniden görebilirsiniz.
4. Diğer bilgisayarda eklenti Gelişmiş → Özel proxy → SOCKS5 seçin; bu sunucu adresini ve 1082 portunu girip kabul ederek kaydedin. İstemcide yardımcı kurulumu veya yönetici izni gerekmez.
5. Kapatmak için aynı menüden **2 — OFF / KAPAT** seçin. Yalnız LAN hizmeti ve ona ait güvenlik duvarı kuralı silinir; 1080 üzerindeki yerel geçit çalışmayı sürdürür. Tüm yardımcıları kaldırmak için helper/uninstall.cmd dosyasını yönetici olarak çalıştırın.

Yalnız etkin Ethernet/Wi-Fi üzerindeki RFC1918 IPv4 adresi seçilebilir. Windows ağ profili Özel olmalı, güvenlik duvarı açık olmalı ve hariç tutulan arayüz olmamalıdır. Genel, Etki Alanı ve karma profiller reddedilir. Güvenlik duvarı ve uygulama kontrolü istemcileri seçilen arayüzün tam alt ağıyla sınırlar. IPv6 veya tüm adresleri dinleyen joker bağlama yoktur. Profil, IP veya alt ağ değişirse aktarım ve etkin bağlantılar durdurulur; aynı güvenilir bağlama geri geldiğinde otomatik devam eder. Yardımcı güncellemesi paylaşımı kapatır; açık bırakılan paylaşım aynı uygun arayüz mevcutsa Windows ile başlar.

Yalnız güvendiğiniz yerel ağda açın: izinli alt ağdaki her cihaz kimlik doğrulamasız SOCKS5 geçidini kullanabilir. LAN SOCKS aktarımı şifresizdir; HTTPS/WSS içeriği uçtan uca şifreli kalır. Modemde 1082 port yönlendirmesi açmayın. Dış bağlantının kaynağını yerel IP'ye çeviren NAT, yalnız alt ağ kontrolüyle ayırt edilemez. Misafir Wi-Fi/istemci izolasyonu bağlantıyı engelleyebilir. Sabit sunucu IP'si veya DHCP rezervasyonu kullanmak kolaylık sağlar.

Chrome eklentisi Windows hizmetlerini/güvenlik duvarını doğrudan değiştiremez; aç/kapa denetimi sunucudaki share.cmd menüsüdür. DNS ayarı veya güvenlik duvarı profil korumaları değiştirilmez.

Paylaşım denetimi, Windows'un hizmete özel güvenlik duvarı kuralını eşleştirebilmesi için geçidi başlatmadan önce hizmet kimliğini (SID) etkinleştirir. Eski ön sürüm sunucuda çalışıp ikinci cihazda çalışmıyorsa sunucudaki yardımcıyı güncelleyin ve paylaşımı yeniden açın. Güvenlik duvarını açık tutun; istemci eklentisinin yeniden kurulması gerekmez.

Hazır geçit, aynı yönlendirilmiş hedefin eş zamanlı şifreli DNS sorgularını birleştirir. Başarılı yanıtları kalan DNS ömrünü aşmadan, en fazla 30 saniye yalnız süreç belleğinde tutar; başarısız yanıtlar önbelleğe alınmaz. Mevcut çözümleyicilerden son başarılı olan önce denenir; böylece her yeni alt kaynak için erişilemeyen çözümleyicide tekrar beklenmez. Ağ değişince bu durum temizlenir. Yalnız yönlendirilmiş bağlantılar hızlandırılır; normal trafik, sistem DNS'i, öğrenme eşikleri ve tam alan adı eşleştirmesi değişmez. Tarayıcının ilk doğrudan denemesinin süresi ağın yanıtına bağlı kalır.


İçerik filtresi bir engelleme sayfası döndürdüğünde de kendi seçtiğiniz siteyi yönlendirebilirsiniz: o sayfada eklentiyi açın, **Şimdi geçide al** seçeneğine basın ve **Ctrl+F5** ile yenileyin. Bu işlem yalnız o alan adının rotasını değiştirir. Her HTTP hatası veya filtre sayfası otomatik olarak erişim engeli sayılmaz. Cihazdaki güvenlik yazılımı proxy trafiğini de filtreleyebilir; sertifika doğrulaması açık kalır.

## Güncelleme

Chrome Web Store veya Edge Add-ons üzerinden kurulan eklentiyi tarayıcı günceller. Chrome’da GitHub’dan yüklenen kopyayı güncellemek için aşağıdaki adımları izleyin.

1. Depo dosyalarını güncelleyin.
2. Popup içindeki Gelişmiş bölümünden **Eklentiyi yeniden yükle** seçeneğini kullanın veya `chrome://extensions` içindeki eklenti kartının yenile simgesine basın.
3. `helper/` içeriği değişmişse `helper/install.cmd` dosyasını yeniden çalıştırın. Kurucu, güncel hizmeti yenilemeden önce yalnız projeye ait eski ağ bileşenlerini güvenle temizler.

## Kaldırma

1. Eklentiyi Edge veya Chrome’dan kaldırın.
2. Yerel Windows geçidini kurduysanız `helper/uninstall.cmd` dosyasını yönetici olarak çalıştırın. Eklentiyi kaldırmak Windows hizmetlerini kaldırmaz. Kendi proxy'nizi kullanıyorsanız bu adım gerekmez.

Yalnız yardımcıyı kaldırıp eklentiyi tutacaksanız önce anahtarı kapatın veya başka proxy kaydedin. Çıkarılan proje klasörünü sildiyseniz kaldırıcıyı almak için GitHub kaynak/yardımcı paketini yeniden indirip çıkarın. Hizmet dosyalarını elle silmeyin.

Kaldırıcı yalnız bu projeye ait yerel bileşenleri kaldırır; adaptör DNS ayarını veya başka sistem ağ ayarlarını değiştirmez. İşlem doğrulanamazsa başarı mesajı yerine hata döndürür.

## İzinler

- `webRequest` ve HTTP/HTTPS/WS/WSS erişimi: desteklenen bağlantı hatalarını ve başarılı ana sayfa yanıtlarını algılamak.
- `proxy`: yalnız öğrenilen alan adlarına, paketle gelen yerel geçit veya kullanıcının seçtiği özel proxy üzerinden PAC yönlendirmesi uygulamak.
- `storage`: ayarlar ile öğrenilen, yoksayılan ve isteğe bağlı teşhis kayıtlarını cihazda saklamak.
- `activeTab`: popup açıldığında etkin sekmenin alan adını göstermek ve kullanıcı işlemini o sekmeyle ilişkilendirmek.
- `notifications`: yeni öğrenilen hedefi ve kullanıcı tarafından başlatılan durum kontrolü sonucunu bildirmek.
- `scripting`: otomatik öğrenilen harici iframe'i üst sayfayı yenilemeden tekrar yüklemek.

Eklenti uzaktan JavaScript çalıştırmaz, sayfa içeriği toplamaz, HTTPS şifresini çözmez ve özel sertifika kurmaz.

## Yerel yardımcı

Paketle gelen yerel geçit yalnız `127.0.0.1:1080` üzerinde dinler. İlk kurulumda yerel veya özel proxy açıkça seçilmelidir. Uyumlu bir proxy işleten kullanıcı Gelişmiş ayarlardan kimlik doğrulaması gerektirmeyen SOCKS5, SOCKS4, HTTP veya HTTPS uç noktası seçebilir; özel proxy bilgileri `chrome.storage.local` içinde kalır ve doğrudan trafik bu uç noktaya gönderilmez. Yerel yardımcının yönlendirdiği alan adlarında kimliği doğrulanan şifreli DNS cevabı önceliklidir; her sağlayıcı ayrı süre sınırıyla denenir ve biri engellendiğinde bağlantı bütçesinin tamamını tüketmeden sıradakine geçilir. Şifreli çözümleme kullanılabilir bir adres üretemezse mevcut sistem çözümleyicisine geri dönülür. Yalnız genel doğrudan veya DNS ile çözülmüş hedef IP'ler aktarılır; özel, loopback ve link-local hedefler reddedilir. Yerel geçit, yönlendirilmiş HTTPS hedeflerinde çözülen adresle TLS kurulabildiğini doğrularsa normal TCP bağlantısını kullanabilir. Kontrol başarısız olursa `127.0.0.1:1081` üzerindeki ByeDPI arka geçidi kullanılır. Tarayıcı iki yolda da hedefin sertifikasını doğrular. İki Windows hizmeti de kısıtlı `LocalService` hesabıyla, bağımlılık sıralaması, otomatik başlangıç ve kontrollü yeniden başlatma politikalarıyla çalışır. Normal ve yönlendirilmemiş trafik cihazın mevcut DNS'ini ve doğrudan yolunu kullanmayı sürdürür. Geçit henüz başlıyorsa yönlendirilmiş ana sayfalar kısa aralıklarla ve sabit bir sınırla yeniden denenir. Kurulum:

- paketlenen iki ikilinin SHA-256 değerlerini kopyalamadan önce ve sonra doğrular;
- klasörü yalnız SYSTEM, yöneticiler ve hizmet hesabının erişebileceği ACL ile sınırlar;
- DNS/NRPT kuralı, kayıt defteri girdisi veya zamanlanmış görev oluşturmaz;
- yalnız eski DNS tabanlı sürümlerin kesin olarak tanımlanmış kalıntılarını kaldırır ve devam etmeden önce sonucu doğrular.

Kaynak, derleme, sürüm, hash ve lisans bilgileri `helper/bin/SOURCE.md`, `helper/bin/GATEWAY_SOURCE.md` ve `THIRD_PARTY_NOTICES.md` dosyalarındadır.

## Teşhis ve genel durum kontrolü

Hata ayıklama günlüğü varsayılan olarak kapalıdır. Açıldığında son 150 sınırlı olayı cihazda tutar; kayıtlar toplu yazılır ve tam URL, sorgu, çerez, form verisi veya sayfa içeriği içermez.

Genel durum sorgusu sınırlıdır: her istek, yanıt gövdesinin okunması dâhil, toplam bütçeden kalan süreyle sınırlanır; yanıt vermeyen bir sağlayıcı sorguyu askıda bırakmak yerine sonlandırır.

**Genel durumu kontrol et** işlemi yalnız kullanıcı düğmeye bastığında çalışır. Kontrol edilen alan adı [Globalping](https://globalping.io) API'sine gönderilir; otomatik dış sorgu yapılmaz.
Birden fazla dış nokta hedefin erişilemediğini doğrularsa çevrimdışı hedefi yerel geçitte tekrar tekrar denemek yerine eşleşen öğrenilmiş rota kaldırılır.

## Gizlilik ve güvenlik

- Geliştirici telemetrisi, analiz sunucusu, reklam veya affiliate kodu yoktur.
- Gezinme verileri satılmaz ve reklam hedeflemede kullanılmaz.
- Ana anahtar kapatıldığında Chrome proxy ayarı temizlenir.
- Başka bir eklenti veya yönetici proxy ayarını kontrol ediyorsa bu eklenti onu geçersiz kılmaz.
- Bildirim Chrome tarafından kabul edildiği halde görünmüyorsa işletim sisteminin bildirim ve rahatsız etmeyin ayarları geçerlidir.

Ayrıntılar: `PRIVACY.md`, `SECURITY.md` ve `RESPONSIBLE_USE.md`.

## Geliştirme doğrulaması

```text
node --check background.js
node --check i18n.js
node --check popup-preview.js
node --check popup.js
node tests/background.test.cjs
node tests/popup.test.cjs
node tests/helper-migration.test.cjs
node scripts/repository-audit.cjs --history
node scripts/build-store-zip.cjs
```

`scripts/build-store-zip.cjs`, Chrome Web Store arşivini yalnız eklentinin çalışma zamanı dosyaları ve simgeleriyle `dist/` altına yazar. Paketlenen açılır pencereden geliştirmeye özgü önizleme betiğini çıkarır; yardımcı ikili, test, geliştirme betiği veya depo belgesi arşive girerse yazmayı reddeder.

Denetim; izin-belge uyumunu, hassas veri ve genel hedef adlarını, yasaklı DNS/PowerShell davranışını, sınırlandırılmış eski sürüm geçişini, ikili hash'ini, hizmet hesabını, dinamik kod kullanımını ve Git geçmişini kontrol eder.

## Sınırlar

- Eklenti, kurulu olduğu Edge veya Chrome profilindeki trafiği kapsar.
- Gerçek sunucu kesintisini veya internet bağlantısı kaybını düzeltemez.
- Ağ sağlayıcıları değiştikçe yerel uyumluluk profili güncelleme gerektirebilir.
- Kaynak kod belirli bir kullanıcıya, cihaza, ağa veya gerçek hedef listesine göre özelleştirilmez.

## Lisans

Projenin özgün kodu MIT lisanslıdır. Birlikte dağıtılan üçüncü taraf bileşenler kendi lisans koşullarına tabidir.

<p align="center">
  <a href="https://buymeacoffee.com/ezerche">
    <img src="assets/support-button.svg" alt="Bir kahve ısmarla" width="220">
  </a>
</p>

## Gizlilik ve mağaza gönderimi

[Gizlilik bildirimi](PRIVACY_TR.md), [İngilizce politika](PRIVACY.md), [mağaza metinleri ve inceleme adımları](STORE_LISTING.md) ile [hazırlık durumu](STORE_READINESS.md) belgelerine bakın. Hedef alan adları seçilen proxy'ye; yerel yardımcı kullanılırsa şifreli DNS sağlayıcılarına ulaşır. HTTP içeriği proxy işletmecisince okunabilir; HTTPS uçtan uca şifreli kalır. Geliştirici telemetrisi ve uzaktan çalıştırılabilir kod yoktur.
