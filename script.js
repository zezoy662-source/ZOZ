const toggle = document.getElementById("langToggle");
const year = document.getElementById("year");
year.textContent = new Date().getFullYear();
let language = "en";
toggle.addEventListener("click", () => {
  language = language === "en" ? "ar" : "en";
  document.documentElement.lang = language;
  document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
  document.querySelectorAll("[data-en][data-ar]").forEach((element) => {
    element.innerHTML = element.dataset[language];
  });
  toggle.textContent = language === "en" ? "عربي" : "English";
});